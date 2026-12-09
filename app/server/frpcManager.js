const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const DOWNLOAD_API_URL = 'https://user.mslmc.net/api/frp/download';
const LEGACY_FRPC_VERSION = 'v0.69';
const CORE_LOG_MAX_LINES = 500;

class FrpcManager {
  constructor() {
    this.processes = new Map(); // tunnelId -> { pid, proc, startTime, configFile, logFile }
    this._coreOpPromise = null;
    this._coreUpdating = false;
    this._lastCoreResult = null;
  }

  getSystemArch() {
    const arch = os.arch();
    if (arch === 'x64') return 'amd64';
    if (arch === 'arm64') return 'arm64';
    if (arch === 'arm') return 'arm';
    if (arch === 'riscv64') return 'riscv64';
    if (arch === 'loong64') return 'loong64';
    return 'amd64';
  }

  getFrpcPath(appDest) {
    return path.join(appDest, 'bin', 'frpc');
  }

  getFrpcBackupPath(appDest) {
    return path.join(appDest, 'bin', 'frpc.bak');
  }

  getPersistentFrpcPath(pkgVar) {
    return pkgVar ? path.join(pkgVar, 'bin', 'frpc') : '';
  }

  getPersistentBackupPath(pkgVar) {
    return pkgVar ? path.join(pkgVar, 'bin', 'frpc.bak') : '';
  }

  hasBackup(appDest) {
    return fs.existsSync(this.getFrpcBackupPath(appDest));
  }

  _copyFileAtomic(srcPath, destPath, mode = 0o755) {
    const destDir = path.dirname(destPath);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    fs.copyFileSync(srcPath, tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, destPath);
  }

  syncToPersistentBin(appDest, pkgVar) {
    if (!pkgVar) return;
    const frpcPath = this.getFrpcPath(appDest);
    const backupPath = this.getFrpcBackupPath(appDest);
    const persistPath = this.getPersistentFrpcPath(pkgVar);
    const persistBackupPath = this.getPersistentBackupPath(pkgVar);

    try {
      if (fs.existsSync(frpcPath)) {
        this._copyFileAtomic(frpcPath, persistPath, 0o755);
      }
      if (fs.existsSync(backupPath)) {
        this._copyFileAtomic(backupPath, persistBackupPath, 0o755);
      } else if (persistBackupPath && fs.existsSync(persistBackupPath)) {
        try { fs.unlinkSync(persistBackupPath); } catch {}
      }
    } catch (e) {
      console.warn('[frpcManager] Failed to sync frpc binary to persistent storage:', e.message);
    }
  }

  isCoreUpdating() {
    return this._coreUpdating;
  }

  getLastCoreResult() {
    return this._lastCoreResult;
  }

  // --- Shared atomic app config helpers (PKG_VAR/data/config.json) ---
  getAppConfig(pkgVar) {
    if (!pkgVar) return {};
    try {
      const f = path.join(pkgVar, 'data', 'config.json');
      if (fs.existsSync(f)) {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      }
    } catch {}
    return {};
  }

  saveAppConfig(pkgVar, cfg) {
    if (!pkgVar) return cfg;
    try {
      const d = path.join(pkgVar, 'data');
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, 'config.json');
      const tmp = path.join(d, `config.json.tmp.${process.pid}.${Date.now()}`);
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
      fs.renameSync(tmp, f);
    } catch (err) {
      console.error('[frpcManager] Failed to save config.json:', err);
    }
    return cfg;
  }

  updateAppConfig(pkgVar, patch) {
    const current = this.getAppConfig(pkgVar);
    const next = { ...current, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    return this.saveAppConfig(pkgVar, next);
  }

  readStoredToken(pkgVar) {
    if (!pkgVar) return '';
    try {
      const tokenFile = path.join(pkgVar, 'data', 'token');
      if (fs.existsSync(tokenFile)) {
        return fs.readFileSync(tokenFile, 'utf8').trim();
      }
    } catch {}
    return '';
  }

  // Ensure pre-existing frpc installations without recorded version are tagged as v0.69
  syncLegacyFrpcVersion(appDest, pkgVar) {
    if (!pkgVar) return '';
    const cfg = this.getAppConfig(pkgVar);
    const installed = fs.existsSync(this.getFrpcPath(appDest));
    if (installed && !cfg.frpcVersion) {
      this.updateAppConfig(pkgVar, { frpcVersion: LEGACY_FRPC_VERSION });
      this.appendCoreLog(pkgVar, `检测到已有 frpc 核心且配置未记录版本，已初始化版本号为 ${LEGACY_FRPC_VERSION}`);
      return LEGACY_FRPC_VERSION;
    }
    return cfg.frpcVersion || '';
  }

  // --- Core Operation Logs ---
  appendCoreLog(pkgVar, message, level = 'INFO') {
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    const line = `[${ts}] [${level}] ${message}`;
    if (level === 'ERROR') {
      console.error(`[frpcManager] ${message}`);
    } else if (level === 'WARN') {
      console.warn(`[frpcManager] ${message}`);
    } else {
      console.log(`[frpcManager] ${message}`);
    }

    if (!pkgVar) return line;
    try {
      const logDir = path.join(pkgVar, 'logs');
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      const logFile = path.join(logDir, 'frpc-core.log');
      fs.appendFileSync(logFile, line + '\n', 'utf8');

      // Trim file periodically if it grows past limit
      try {
        const stat = fs.statSync(logFile);
        if (stat.size > 128 * 1024) {
          const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
          fs.writeFileSync(logFile, lines.slice(-CORE_LOG_MAX_LINES).join('\n') + '\n', 'utf8');
        }
      } catch {}
    } catch {}
    return line;
  }

  getCoreLogs(pkgVar, maxLines = 80) {
    if (!pkgVar) return '';
    const logFile = path.join(pkgVar, 'logs', 'frpc-core.log');
    if (!fs.existsSync(logFile)) return '';
    try {
      const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      return lines.slice(-maxLines).join('\n');
    } catch (e) {
      return `读取核心日志失败: ${e.message}`;
    }
  }

  // --- Version Parsing & Comparison ---
  normalizeVersion(ver) {
    return String(ver || '').trim().replace(/^v(?=\d)/i, '');
  }

  parseVersion(ver) {
    const clean = this.normalizeVersion(ver);
    const dashIdx = clean.indexOf('-');
    const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const metaStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : '';
    const coreNums = coreStr.split('.').map((part) => {
      const m = /^(\d+)/.exec(part);
      return m ? parseInt(m[1], 10) : 0;
    });
    while (coreNums.length < 3) coreNums.push(0);
    const metaParts = metaStr
      ? metaStr.split(/[.-]/).filter(Boolean).map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg.toLowerCase()))
      : [];
    return { coreNums, metaStr, metaParts };
  }

  compareVersions(a, b) {
    const pa = this.parseVersion(a);
    const pb = this.parseVersion(b);
    const maxCore = Math.max(pa.coreNums.length, pb.coreNums.length);
    for (let i = 0; i < maxCore; i++) {
      const va = pa.coreNums[i] ?? 0;
      const vb = pb.coreNums[i] ?? 0;
      if (va !== vb) return va > vb ? 1 : -1;
    }

    if (pa.metaStr === pb.metaStr) return 0;
    if (!pa.metaStr && pb.metaStr) return -1;
    if (pa.metaStr && !pb.metaStr) return 1;

    const maxMeta = Math.max(pa.metaParts.length, pb.metaParts.length);
    for (let i = 0; i < maxMeta; i++) {
      const ma = pa.metaParts[i];
      const mb = pb.metaParts[i];
      if (ma === undefined) return -1;
      if (mb === undefined) return 1;
      if (typeof ma === 'number' && typeof mb === 'number') {
        if (ma !== mb) return ma > mb ? 1 : -1;
      } else {
        const sa = String(ma);
        const sb = String(mb);
        if (sa !== sb) return sa > sb ? 1 : -1;
      }
    }
    return 0;
  }

  // --- Networking Helpers ---
  fetchJson(url, options = {}) {
    const timeoutMs = options.timeoutMs || 15000;
    const maxRedirects = options.maxRedirects ?? 5;

    const doRequest = (targetUrl, redirectsLeft) => new Promise((resolve, reject) => {
      let parsedUrl;
      try {
        parsedUrl = new URL(targetUrl);
      } catch (e) {
        return reject(new Error(`非法请求地址: ${targetUrl}`));
      }

      const transport = parsedUrl.protocol === 'http:' ? http : https;
      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || 'GET',
        headers: {
          'User-Agent': 'MSL-FRP-fnOS/1.2.3',
          ...(options.headers || {})
        }
      };

      let settled = false;
      let req = null;
      const overallTimer = setTimeout(() => {
        const err = new Error(`请求总耗时超时 (${Math.round(timeoutMs / 1000)}s)`);
        if (req) req.destroy(err);
        finishErr(err);
      }, timeoutMs);

      const finishErr = (err) => {
        clearTimeout(overallTimer);
        if (settled) return;
        settled = true;
        reject(err);
      };

      req = transport.request(reqOptions, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          clearTimeout(overallTimer);
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          settled = true;
          doRequest(nextUrl, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          clearTimeout(overallTimer);
          if (settled) return;
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return finishErr(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 120)}`));
          }
          try {
            settled = true;
            resolve(JSON.parse(data));
          } catch {
            finishErr(new Error(`JSON 解析失败: ${data.slice(0, 120)}`));
          }
        });
        res.on('error', finishErr);
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
      });
      req.on('error', finishErr);
      if (options.body) req.write(options.body);
      req.end();
    });

    return doRequest(url, maxRedirects);
  }

  downloadFile(url, destPath, timeoutMs = 45000) {
    const maxRedirects = 8;

    const doDownload = (targetUrl, redirectsLeft) => new Promise((resolve, reject) => {
      let parsedUrl;
      try {
        parsedUrl = new URL(targetUrl);
      } catch {
        return reject(new Error(`非法下载地址: ${targetUrl}`));
      }

      const transport = parsedUrl.protocol === 'http:' ? http : https;
      let settled = false;
      let file = null;
      let currentReq = null;
      const overallTimer = setTimeout(() => {
        const err = new Error(`下载总耗时超时 (${Math.round(timeoutMs / 1000)}s)`);
        if (currentReq) currentReq.destroy(err);
        fail(err);
      }, timeoutMs);

      const fail = (err) => {
        clearTimeout(overallTimer);
        if (settled) return;
        settled = true;
        if (file) {
          try { file.destroy(); } catch {}
        }
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {}
        reject(err);
      };

      const req = transport.get(parsedUrl, {
        headers: { 'User-Agent': 'MSL-FRP-fnOS/1.2.3' }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          clearTimeout(overallTimer);
          if (redirectsLeft <= 0) {
            return fail(new Error('下载重定向次数过多'));
          }
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          settled = true;
          doDownload(nextUrl, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          return fail(new Error(`下载失败，远端返回状态码 HTTP ${res.statusCode}`));
        }

        const hash = crypto.createHash('sha256');
        let bytes = 0;
        file = fs.createWriteStream(destPath);

        file.on('error', (err) => fail(new Error(`写入临时文件失败: ${err.message}`)));
        res.on('error', (err) => fail(new Error(`读取下载流失败: ${err.message}`)));
        res.on('data', (chunk) => {
          bytes += chunk.length;
          hash.update(chunk);
        });

        file.on('finish', () => {
          file.close((closeErr) => {
            clearTimeout(overallTimer);
            if (settled) return;
            if (closeErr) return fail(new Error(`关闭临时文件失败: ${closeErr.message}`));
            if (bytes === 0) return fail(new Error('下载的文件为空 (0 字节)'));
            settled = true;
            resolve({ bytes, sha256: hash.digest('hex').toLowerCase() });
          });
        });

        res.pipe(file);
      });

      currentReq = req;
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`下载超时 (${Math.round(timeoutMs / 1000)}s)`));
      });
      req.on('error', (err) => {
        if (currentReq && currentReq.destroyed && err.message) {
          return fail(err);
        }
        fail(new Error(`下载请求异常: ${err.message}`));
      });
    });

    return doDownload(url, maxRedirects);
  }

  // Fetch latest Linux release from https://user.mslmc.net/api/frp/download
  async fetchLatestFrpcRelease(arch = this.getSystemArch(), timeoutMs = 15000) {
    const res = await this.fetchJson(DOWNLOAD_API_URL, { timeoutMs });
    if (!res || res.code !== 200 || !res.data || !Array.isArray(res.data.cli)) {
      throw new Error(`MSL 下载接口返回异常: ${res?.msg || `code=${res?.code}`}`);
    }

    const candidates = [];
    for (const entry of res.data.cli) {
      const version = typeof entry?.version === 'string' ? entry.version.trim() : '';
      const pkg = entry?.download?.Linux?.[arch];
      if (!version || !pkg || typeof pkg.url !== 'string' || !pkg.url.trim()) continue;
      candidates.push({
        version,
        url: pkg.url.trim(),
        sha256: typeof pkg.sha256 === 'string' ? pkg.sha256.trim().toLowerCase() : '',
        description: typeof pkg.description === 'string' ? pkg.description.trim() : '',
        arch
      });
    }

    if (candidates.length === 0) {
      throw new Error(`未在 MSL 下载接口中找到适用于 Linux/${arch} 的 frpc 核心`);
    }

    candidates.sort((a, b) => this.compareVersions(b.version, a.version));
    return candidates[0];
  }

  async verifyFrpcBinary(binaryPath) {
    return new Promise((resolve, reject) => {
      execFile(binaryPath, ['--version'], { timeout: 5000 }, (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr?.trim() || err.message || '执行 --version 失败'));
        }
        resolve((stdout || '').trim());
      });
    });
  }

  // --- Running Tunnel Inspection & Lifecycle Helpers ---
  getRunningTunnelIds(pkgVar) {
    const running = new Set();
    for (const [tid, info] of this.processes.entries()) {
      if (!info || info.hasError) continue;
      try {
        process.kill(info.pid, 0);
        running.add(Number(tid));
      } catch {}
    }

    if (pkgVar) {
      const runDir = path.join(pkgVar, 'run');
      if (fs.existsSync(runDir)) {
        try {
          for (const f of fs.readdirSync(runDir)) {
            const m = /^tunnel_(\d+)\.pid$/.exec(f);
            if (!m) continue;
            const tid = Number(m[1]);
            const pid = parseInt(fs.readFileSync(path.join(runDir, f), 'utf8').trim(), 10);
            if (pid > 0) {
              try {
                process.kill(pid, 0);
                running.add(tid);
              } catch {}
            }
          }
        } catch {}
      }
    }
    return Array.from(running).sort((a, b) => a - b);
  }

  async stopTunnelsAndWait(pkgVar, tunnelIds, timeoutMs = 4000) {
    if (!tunnelIds || tunnelIds.length === 0) return;
    const pids = new Map();
    for (const tid of tunnelIds) {
      let pid = this.processes.get(tid)?.pid || null;
      if (!pid && pkgVar) {
        try {
          const p = path.join(pkgVar, 'run', `tunnel_${tid}.pid`);
          if (fs.existsSync(p)) pid = parseInt(fs.readFileSync(p, 'utf8').trim(), 10);
        } catch {}
      }
      if (pid) pids.set(tid, pid);
      try {
        this.stopTunnel(pkgVar, tid);
      } catch {}
    }

    const start = Date.now();
    let escalated = false;
    while (Date.now() - start < timeoutMs) {
      let anyAlive = false;
      for (const pid of pids.values()) {
        try {
          process.kill(pid, 0);
          anyAlive = true;
        } catch {}
      }
      if (!anyAlive) break;

      if (!escalated && Date.now() - start >= 1500) {
        escalated = true;
        for (const pid of pids.values()) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    // Brief grace period for frps server to release old proxy sessions
    await new Promise((r) => setTimeout(r, 600));
  }

  isCoreCrashError(errMsg) {
    const msg = String(errMsg || '').toLowerCase();
    return (
      msg.includes('frpc 进程提前退出') ||
      msg.includes('spawn') ||
      msg.includes('enoent') ||
      msg.includes('eacces') ||
      msg.includes('enoexec') ||
      msg.includes('unknown flag') ||
      msg.includes('unknown field') ||
      msg.includes('unmarshal') ||
      msg.includes('decode') ||
      msg.includes('toml') ||
      msg.includes('syntax') ||
      msg.includes('invalid argument')
    );
  }

  async restartTunnels(appDest, pkgVar, userToken, tunnelIds) {
    const restarted = [];
    const failed = [];
    const token = userToken || this.readStoredToken(pkgVar);
    for (const tid of tunnelIds) {
      try {
        await this.startTunnel(appDest, pkgVar, token, tid);
        restarted.push(tid);
      } catch (err) {
        failed.push({
          id: tid,
          error: err.message || String(err),
          isCoreCrash: this.isCoreCrashError(err.message)
        });
      }
    }
    return { restarted, failed };
  }

  // --- Atomic Rollback ---
  async rollbackFrpc(appDest, pkgVar, options = {}) {
    const {
      userToken = '',
      reason = '手动回退或升级验证失败',
      markFailedVersion = '',
      restartRunning = true
    } = options;

    const frpcPath = this.getFrpcPath(appDest);
    const backupPath = this.getFrpcBackupPath(appDest);
    if (!fs.existsSync(backupPath)) {
      throw new Error('未找到可用的上一版本备份 (bin/frpc.bak)，无法回退');
    }

    const cfg = this.getAppConfig(pkgVar);
    const targetVersion = cfg.frpcPrevVersion || LEGACY_FRPC_VERSION;
    const runningIds = restartRunning ? this.getRunningTunnelIds(pkgVar) : [];

    this.appendCoreLog(pkgVar, `开始执行核心回退至 ${targetVersion}，原因: ${reason}`, 'WARN');

    if (runningIds.length > 0) {
      this.appendCoreLog(pkgVar, `正在暂停 ${runningIds.length} 条运行中隧道以执行核心回退: [${runningIds.join(', ')}]`);
      await this.stopTunnelsAndWait(pkgVar, runningIds);
    }

    const binDir = path.dirname(frpcPath);
    const stagedRollback = path.join(binDir, `frpc.rollback.${Date.now()}`);
    fs.copyFileSync(backupPath, stagedRollback);
    fs.chmodSync(stagedRollback, 0o755);
    fs.renameSync(stagedRollback, frpcPath);

    let binaryVersionOutput = '';
    try {
      binaryVersionOutput = await this.verifyFrpcBinary(frpcPath);
    } catch (err) {
      this.appendCoreLog(pkgVar, `回退核心预检警告: ${err.message}`, 'WARN');
    }

    const patch = {
      frpcVersion: targetVersion,
      frpcPrevVersion: undefined,
      frpcUpdatedAt: new Date().toISOString()
    };
    if (markFailedVersion) {
      patch.frpcFailedVersion = markFailedVersion;
    }
    this.updateAppConfig(pkgVar, patch);

    try { if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath); } catch {}
    const persistBackupPath = this.getPersistentBackupPath(pkgVar);
    try { if (persistBackupPath && fs.existsSync(persistBackupPath)) fs.unlinkSync(persistBackupPath); } catch {}
    this.syncToPersistentBin(appDest, pkgVar);

    let restartSummary = { restarted: [], failed: [] };
    if (runningIds.length > 0) {
      restartSummary = await this.restartTunnels(appDest, pkgVar, userToken, runningIds);
    }

    this.appendCoreLog(
      pkgVar,
      `核心已回退至 ${targetVersion}${binaryVersionOutput ? ` (${binaryVersionOutput})` : ''}，已恢复隧道: ${restartSummary.restarted.length}/${runningIds.length}`
    );

    const result = {
      rolledBack: true,
      version: targetVersion,
      restartedTunnels: restartSummary.restarted,
      failedTunnels: restartSummary.failed,
      message: `已回退至 ${targetVersion}`
    };
    this._lastCoreResult = {
      status: 'rolled_back',
      message: result.message,
      time: new Date().toISOString()
    };
    return result;
  }

  // --- Core Install / Update Orchestrator ---
  async _runWithCoreLock(fn) {
    while (this._coreOpPromise) {
      try { await this._coreOpPromise; } catch {}
    }
    const p = (async () => {
      this._coreUpdating = true;
      try {
        return await fn();
      } finally {
        this._coreUpdating = false;
        this._coreOpPromise = null;
      }
    })();
    this._coreOpPromise = p;
    return p;
  }

  async restoreLocalFrpcFallback(appDest, pkgVar) {
    const frpcPath = this.getFrpcPath(appDest);
    if (fs.existsSync(frpcPath)) {
      try { fs.chmodSync(frpcPath, 0o755); } catch {}
      try {
        await this.verifyFrpcBinary(frpcPath);
        if (pkgVar && !fs.existsSync(this.getPersistentFrpcPath(pkgVar))) {
          this.syncToPersistentBin(appDest, pkgVar);
        }
        return { restored: false, alreadyPresent: true, path: frpcPath };
      } catch (e) {
        this.appendCoreLog(pkgVar, `现有主核心预检异常 (${e.message})，尝试从本地备份恢复`, 'WARN');
      }
    }

    const candidates = [
      { path: this.getFrpcBackupPath(appDest), label: '本地备份 (bin/frpc.bak)', isBackup: true },
      { path: this.getPersistentFrpcPath(pkgVar), label: '持久化核心 (var/bin/frpc)', isBackup: false },
      { path: this.getPersistentBackupPath(pkgVar), label: '持久化备份 (var/bin/frpc.bak)', isBackup: true }
    ];

    const cfg = this.getAppConfig(pkgVar);
    for (const candidate of candidates) {
      if (!candidate.path || !fs.existsSync(candidate.path)) continue;
      try {
        this._copyFileAtomic(candidate.path, frpcPath, 0o755);
        const verOut = await this.verifyFrpcBinary(frpcPath);
        let resolvedVersion = cfg.frpcVersion || LEGACY_FRPC_VERSION;
        if (candidate.isBackup) {
          resolvedVersion = cfg.frpcPrevVersion || LEGACY_FRPC_VERSION;
          this.updateAppConfig(pkgVar, {
            frpcVersion: resolvedVersion,
            frpcPrevVersion: undefined,
            frpcUpdatedAt: new Date().toISOString()
          });
        } else if (!cfg.frpcVersion) {
          resolvedVersion = LEGACY_FRPC_VERSION;
          this.updateAppConfig(pkgVar, { frpcVersion: resolvedVersion });
        }

        // Restore backup alongside main if persistent backup exists
        const persistBak = this.getPersistentBackupPath(pkgVar);
        const appBak = this.getFrpcBackupPath(appDest);
        if (!candidate.isBackup && persistBak && fs.existsSync(persistBak) && !fs.existsSync(appBak)) {
          try { this._copyFileAtomic(persistBak, appBak, 0o755); } catch {}
        }
        this.syncToPersistentBin(appDest, pkgVar);

        this.appendCoreLog(
          pkgVar,
          `已从${candidate.label}恢复 frpc 核心 (${verOut || resolvedVersion})，可离线或更新失败时直接用于启动隧道`
        );
        return { restored: true, source: candidate.label, version: resolvedVersion, path: frpcPath };
      } catch (e) {
        this.appendCoreLog(pkgVar, `从${candidate.label}恢复失败: ${e.message}`, 'WARN');
      }
    }
    return { restored: false, alreadyPresent: false, path: frpcPath };
  }

  async installOrUpdateFrpc(appDest, pkgVar, options = {}) {
    const {
      force = false,
      trigger = 'manual',
      userToken = '',
      apiTimeoutMs = 15000,
      downloadTimeoutMs = 60000
    } = options;

    return this._runWithCoreLock(async () => {
      const frpcPath = this.getFrpcPath(appDest);
      const backupPath = this.getFrpcBackupPath(appDest);
      const binDir = path.dirname(frpcPath);
      const arch = this.getSystemArch();

      if (pkgVar) {
        this.syncLegacyFrpcVersion(appDest, pkgVar);
      }

      const cfg = this.getAppConfig(pkgVar);
      const installed = fs.existsSync(frpcPath);
      const currentVersion = cfg.frpcVersion || (installed ? LEGACY_FRPC_VERSION : '');

      this.appendCoreLog(pkgVar, `开始${force ? '强制重下/更新' : (trigger === 'auto' ? '自动检查更新' : '准备')} frpc 核心 (架构: ${arch}, 当前版本: ${currentVersion || '未安装'})`);

      let release;
      try {
        release = await this.fetchLatestFrpcRelease(arch, apiTimeoutMs);
      } catch (err) {
        const msg = `获取核心版本信息失败: ${err.message}`;
        this.appendCoreLog(pkgVar, msg, 'ERROR');
        this._lastCoreResult = { status: 'error', message: msg, time: new Date().toISOString() };
        throw new Error(msg);
      }

      if (!force && installed && currentVersion) {
        const cmp = this.compareVersions(release.version, currentVersion);
        if (cmp <= 0) {
          const msg = `frpc 核心已是最新版本 (${currentVersion})`;
          this.appendCoreLog(pkgVar, msg);
          this._lastCoreResult = { status: 'up_to_date', message: msg, time: new Date().toISOString() };
          return {
            updated: false,
            skipped: true,
            reason: 'up-to-date',
            path: frpcPath,
            version: currentVersion,
            latestVersion: release.version,
            message: msg
          };
        }
        if (trigger === 'auto' && cfg.frpcFailedVersion === release.version) {
          const msg = `版本 ${release.version} 曾因启动异常触发回退，本次自动更新跳过（可手动强制更新）`;
          this.appendCoreLog(pkgVar, msg, 'WARN');
          this._lastCoreResult = { status: 'skipped_failed_version', message: msg, time: new Date().toISOString() };
          return {
            updated: false,
            skipped: true,
            reason: 'blocked-failed-version',
            path: frpcPath,
            version: currentVersion,
            latestVersion: release.version,
            message: msg
          };
        }
      }

      // Stage 1: Download & verify in isolated staging dir without touching running tunnels
      const tempRoot = '/tmp/mslfrp';
      if (!fs.existsSync(tempRoot)) fs.mkdirSync(tempRoot, { recursive: true });
      const stagingDir = fs.mkdtempSync(path.join(tempRoot, 'core_stage_'));

      let extractedFrpc = null;
      let smokeVersionOutput = '';
      try {
        const isZip = /\.zip(?:$|\?)/i.test(release.url);
        const archivePath = path.join(stagingDir, isZip ? `frpc_${arch}.zip` : `frpc_${arch}.tar.gz`);
        const extractDir = path.join(stagingDir, 'extracted');
        fs.mkdirSync(extractDir, { recursive: true });

        this.appendCoreLog(pkgVar, `正在下载版本 ${release.version}: ${release.url}`);
        const dlInfo = await this.downloadFile(release.url, archivePath, downloadTimeoutMs);
        this.appendCoreLog(pkgVar, `压缩包下载完成 (${(dlInfo.bytes / 1024 / 1024).toFixed(2)} MB)`);

        if (release.sha256 && dlInfo.sha256 !== release.sha256) {
          throw new Error(`SHA-256 校验失败: 预期 ${release.sha256}，实际 ${dlInfo.sha256}`);
        }
        if (release.sha256) {
          this.appendCoreLog(pkgVar, `SHA-256 校验通过 (${dlInfo.sha256.slice(0, 12)}...)`);
        }

        await new Promise((resolve, reject) => {
          const cmd = isZip ? 'unzip' : 'tar';
          const args = isZip ? ['-o', '-q', archivePath, '-d', extractDir] : ['-xzf', archivePath, '-C', extractDir];
          execFile(cmd, args, (err, _stdout, stderr) => {
            if (err) return reject(new Error(`解压失败: ${stderr?.trim() || err.message}`));
            resolve();
          });
        });

        const findFrpc = (dir) => {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              const found = findFrpc(fullPath);
              if (found) return found;
            } else if (entry.isFile() && entry.name === 'frpc') {
              return fullPath;
            }
          }
          return null;
        };

        extractedFrpc = findFrpc(extractDir);
        if (!extractedFrpc) {
          throw new Error('下载的压缩包内未找到 frpc 可执行文件');
        }
        const stat = fs.statSync(extractedFrpc);
        if (stat.size <= 0) {
          throw new Error('解压后的 frpc 文件大小为 0');
        }
        fs.chmodSync(extractedFrpc, 0o755);

        smokeVersionOutput = await this.verifyFrpcBinary(extractedFrpc);
        this.appendCoreLog(pkgVar, `新核心预检通过 (--version: ${smokeVersionOutput || release.version})`);

        // Stage 2: Stop currently running tunnels, backup old binary, atomically install new binary
        if (!fs.existsSync(binDir)) {
          fs.mkdirSync(binDir, { recursive: true });
        }

        const runningIds = this.getRunningTunnelIds(pkgVar);
        if (runningIds.length > 0) {
          this.appendCoreLog(pkgVar, `检测到 ${runningIds.length} 条正在运行的隧道 [${runningIds.join(', ')}]，更新期间将暂停并在完成后自动恢复`);
          await this.stopTunnelsAndWait(pkgVar, runningIds);
        }

        const hadExisting = fs.existsSync(frpcPath);
        if (hadExisting) {
          const tmpBak = `${backupPath}.tmp.${Date.now()}`;
          fs.copyFileSync(frpcPath, tmpBak);
          fs.chmodSync(tmpBak, 0o755);
          fs.renameSync(tmpBak, backupPath);
        }

        const stagedBin = path.join(binDir, `frpc.new.${Date.now()}`);
        try {
          fs.copyFileSync(extractedFrpc, stagedBin);
          fs.chmodSync(stagedBin, 0o755);
          fs.renameSync(stagedBin, frpcPath);
          await this.verifyFrpcBinary(frpcPath);
        } catch (installErr) {
          try { if (fs.existsSync(stagedBin)) fs.unlinkSync(stagedBin); } catch {}
          this.appendCoreLog(pkgVar, `替换或安装后校验失败，正在回退: ${installErr.message}`, 'ERROR');
          if (hadExisting && fs.existsSync(backupPath)) {
            await this.rollbackFrpc(appDest, pkgVar, {
              userToken,
              reason: `安装后校验失败: ${installErr.message}`,
              markFailedVersion: trigger === 'auto' ? release.version : '',
              restartRunning: false
            });
            if (runningIds.length > 0) {
              await this.restartTunnels(appDest, pkgVar, userToken, runningIds);
            }
          }
          throw installErr;
        }

        // Persist updated version in config.json and mirror binaries to persistent PKG_VAR/bin
        const previousVersion = currentVersion || (hadExisting ? LEGACY_FRPC_VERSION : '');
        this.updateAppConfig(pkgVar, {
          frpcVersion: release.version,
          frpcPrevVersion: previousVersion && previousVersion !== release.version ? previousVersion : cfg.frpcPrevVersion,
          frpcUpdatedAt: new Date().toISOString(),
          frpcFailedVersion: undefined
        });
        this.syncToPersistentBin(appDest, pkgVar);

        // Stage 3: Restart previously running tunnels and verify none crash due to core incompatibility
        let restartSummary = { restarted: [], failed: [] };
        if (runningIds.length > 0) {
          this.appendCoreLog(pkgVar, `正在恢复启动 ${runningIds.length} 条隧道...`);
          restartSummary = await this.restartTunnels(appDest, pkgVar, userToken, runningIds);

          const hasFatalCoreCrash = restartSummary.failed.some((f) => f.isCoreCrash);
          const allFailed = restartSummary.restarted.length === 0 && restartSummary.failed.length > 0;
          if ((hasFatalCoreCrash || allFailed) && hadExisting && fs.existsSync(backupPath)) {
            const firstErr = restartSummary.failed[0]?.error || '隧道重启全部失败';
            this.appendCoreLog(pkgVar, `新核心启动隧道异常 (${firstErr})，触发自动回退`, 'ERROR');

            // Roll back binary & config
            const rollbackRes = await this.rollbackFrpc(appDest, pkgVar, {
              userToken,
              reason: `新核心重启隧道异常: ${firstErr}`,
              markFailedVersion: trigger === 'auto' ? release.version : '',
              restartRunning: false
            });
            const recoveryRestart = await this.restartTunnels(appDest, pkgVar, userToken, runningIds);
            const finalErrMsg = `更新至 ${release.version} 后隧道启动异常，已自动回退到 ${rollbackRes.version} (原错误: ${firstErr})`;
            this._lastCoreResult = {
              status: 'rolled_back',
              message: finalErrMsg,
              time: new Date().toISOString()
            };
            return {
              updated: false,
              rolledBack: true,
              path: frpcPath,
              version: rollbackRes.version,
              attemptedVersion: release.version,
              previousVersion,
              backupAvailable: fs.existsSync(backupPath),
              restartedTunnels: recoveryRestart.restarted,
              failedTunnels: recoveryRestart.failed,
              message: finalErrMsg
            };
          }
        }

        const msg = `frpc 核心已成功${installed ? '更新' : '下载'}至 ${release.version}${restartSummary.restarted.length > 0 ? `，已恢复 ${restartSummary.restarted.length} 条隧道` : ''}`;
        this.appendCoreLog(pkgVar, msg);
        this._lastCoreResult = {
          status: 'success',
          message: msg,
          time: new Date().toISOString()
        };

        return {
          updated: true,
          skipped: false,
          rolledBack: false,
          path: frpcPath,
          version: release.version,
          previousVersion,
          backupAvailable: fs.existsSync(backupPath),
          restartedTunnels: restartSummary.restarted,
          failedTunnels: restartSummary.failed,
          message: msg
        };
      } catch (err) {
        const errMsg = err.message || String(err);
        this.appendCoreLog(pkgVar, `核心下载/更新失败: ${errMsg}`, 'ERROR');
        this._lastCoreResult = {
          status: 'error',
          message: errMsg,
          time: new Date().toISOString()
        };
        throw err;
      } finally {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch {}
      }
    });
  }

  async ensureFrpc(appDest, pkgVar = '', options = {}) {
    const force = Boolean(options?.force);
    const frpcPath = this.getFrpcPath(appDest);

    if (!force) {
      // Wait for any active core update/download before checking existence
      if (this._coreOpPromise) {
        try { await this._coreOpPromise; } catch {}
      }
      if (fs.existsSync(frpcPath)) {
        try { fs.chmodSync(frpcPath, 0o755); } catch {}
        if (pkgVar) {
          this.syncLegacyFrpcVersion(appDest, pkgVar);
          if (!fs.existsSync(this.getPersistentFrpcPath(pkgVar))) {
            this.syncToPersistentBin(appDest, pkgVar);
          }
        }
        return frpcPath;
      }

      // Restore from persistent/backup local binary before trying network download
      if (pkgVar) {
        const localRestore = await this.restoreLocalFrpcFallback(appDest, pkgVar);
        if (localRestore.restored || localRestore.alreadyPresent) {
          return frpcPath;
        }
      }
    }

    try {
      const res = await this.installOrUpdateFrpc(appDest, pkgVar, {
        force,
        trigger: options.trigger || 'manual',
        userToken: options.userToken || ''
      });
      return res.path || frpcPath;
    } catch (err) {
      if (!force && pkgVar) {
        const localRestore = await this.restoreLocalFrpcFallback(appDest, pkgVar);
        if (localRestore.restored || localRestore.alreadyPresent) {
          return frpcPath;
        }
      }
      throw err;
    }
  }

  async checkForUpdates(appDest, pkgVar) {
    const arch = this.getSystemArch();
    const installed = fs.existsSync(this.getFrpcPath(appDest));
    const currentVersion = this.syncLegacyFrpcVersion(appDest, pkgVar);
    const release = await this.fetchLatestFrpcRelease(arch, 15000);
    const hasUpdate = !installed || !currentVersion || this.compareVersions(release.version, currentVersion) > 0;
    return {
      installed,
      arch,
      currentVersion,
      latestVersion: release.version,
      hasUpdate,
      description: release.description,
      url: release.url,
      sha256: release.sha256
    };
  }

  async autoUpdateFrpc(appDest, pkgVar, userToken = '') {
    const cfg = this.getAppConfig(pkgVar);
    if (cfg.frpcAutoUpdate === false) {
      this.syncLegacyFrpcVersion(appDest, pkgVar);
      return { updated: false, skipped: true, reason: 'disabled' };
    }
    return this.installOrUpdateFrpc(appDest, pkgVar, {
      force: false,
      trigger: 'auto',
      userToken,
      apiTimeoutMs: 10000,
      downloadTimeoutMs: 25000
    });
  }

  getCoreInfo(appDest, pkgVar) {
    const frpcPath = this.getFrpcPath(appDest);
    const installed = fs.existsSync(frpcPath);
    const arch = this.getSystemArch();
    const version = this.syncLegacyFrpcVersion(appDest, pkgVar);
    const cfg = this.getAppConfig(pkgVar);
    return {
      installed,
      arch,
      path: frpcPath,
      version,
      prevVersion: cfg.frpcPrevVersion || '',
      hasBackup: this.hasBackup(appDest),
      autoUpdate: cfg.frpcAutoUpdate !== false,
      updatedAt: cfg.frpcUpdatedAt || '',
      failedVersion: cfg.frpcFailedVersion || '',
      updating: this._coreUpdating,
      lastResult: this._lastCoreResult,
      recentLogs: this.getCoreLogs(pkgVar, 80)
    };
  }

  // --- Tunnel Lifecycle ---
  async startTunnel(appDest, pkgVar, userToken, tunnelId) {
    const numericId = Number(tunnelId);

    // Check if already running
    const existing = this.getTunnelStatus(pkgVar, [numericId]);
    if (existing[numericId] && existing[numericId].running) {
      return { status: 'running', pid: existing[numericId].pid, alreadyRunning: true };
    }

    // Clean up in-memory reference of any old instance before starting anew
    if (this.processes.has(numericId)) {
      const old = this.processes.get(numericId);
      this.processes.delete(numericId);
      try { if (old.proc && !old.proc.killed) old.proc.kill('SIGKILL'); } catch {}
    }

    const frpcBin = await this.ensureFrpc(appDest, pkgVar, { force: false, userToken });

    // 1. Fetch live dynamic configuration in TOML format from MSL Cloud API, or fallback to persistent cached config
    let tomlContent = '';
    const persistentDir = path.join(pkgVar, 'data', 'configs');
    const persistentConfigFile = path.join(persistentDir, `tunnel_${numericId}.toml`);

    if (userToken) {
      try {
        console.log(`[frpcManager] Fetching dynamic config for tunnel ${numericId}...`);
        const configUrl = `https://user.mslmc.net/api/frp/getTunnelConfig?id=${numericId}&format=toml`;
        const configRes = await this.fetchJson(configUrl, {
          headers: {
            'Authorization': `Bearer ${userToken}`,
            'User-Agent': 'MSL-FRP-fnOS/1.0.0'
          }
        });

        if (configRes && configRes.code === 200 && configRes.data) {
          tomlContent = configRes.data;
          try {
            if (!fs.existsSync(persistentDir)) fs.mkdirSync(persistentDir, { recursive: true });
            fs.writeFileSync(persistentConfigFile, tomlContent, 'utf8');
          } catch (e) {
            console.warn(`[frpcManager] Failed to persist config for tunnel ${numericId}:`, e.message);
          }
        } else {
          console.warn(`[frpcManager] Live config fetch returned error: ${configRes?.msg || 'unknown'}`);
        }
      } catch (err) {
        console.warn(`[frpcManager] Live config fetch request failed: ${err.message}`);
      }
    }

    // Fallback to persistent cached config if live fetch could not be obtained (e.g. login expired or offline)
    if (!tomlContent) {
      if (fs.existsSync(persistentConfigFile)) {
        try {
          tomlContent = fs.readFileSync(persistentConfigFile, 'utf8');
          console.log(`[frpcManager] Using persistent cached configuration for tunnel ${numericId}`);
        } catch (e) {
          console.warn(`[frpcManager] Failed to read cached config for tunnel ${numericId}:`, e.message);
        }
      }
    }

    if (!tomlContent) {
      throw new Error('获取隧道穿透配置失败，且无本地持久化配置缓存');
    }

    // 2. Write runtime temporary configuration
    const tempDir = '/tmp/mslfrp';
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const configFile = path.join(tempDir, `tunnel_${numericId}.toml`);
    fs.writeFileSync(configFile, tomlContent, 'utf8');

    // 3. Prepare log file
    const logDir = path.join(pkgVar, 'logs');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `tunnel_${numericId}.log`);

    // Append startup separator
    const startTimeStr = new Date().toLocaleString();
    fs.appendFileSync(logFile, `\n\n=== [${startTimeStr}] Tunnel ${numericId} Starting ===\n`);

    const logStream = fs.createWriteStream(logFile, { flags: 'a' });

    // 4. Spawn detached child frpc process (ensure XDG_CONFIG_HOME / HOME for AutoTLS cert cache)
    const dataDir = path.join(pkgVar, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const frpcEnv = {
      ...process.env,
      XDG_CONFIG_HOME: dataDir,
      HOME: process.env.HOME || dataDir
    };

    const proc = spawn(frpcBin, ['-c', configFile], {
      detached: true,
      env: frpcEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    proc.stdout.pipe(logStream);
    proc.stderr.pipe(logStream);

    const runDir = path.join(pkgVar, 'run');
    if (!fs.existsSync(runDir)) fs.mkdirSync(runDir, { recursive: true });
    const pidFile = path.join(runDir, `tunnel_${numericId}.pid`);
    fs.writeFileSync(pidFile, String(proc.pid), 'utf8');

    const procRecord = {
      pid: proc.pid,
      proc,
      startTime: Date.now(),
      configFile,
      logFile,
      hasError: false,
      lastError: null
    };
    this.processes.set(numericId, procRecord);

    proc.on('exit', (code, signal) => {
      console.log(`[frpcManager] Tunnel ${numericId} exited with code ${code}, signal ${signal}`);
      this.processes.delete(numericId);
      try { if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile); } catch {}
      try { if (fs.existsSync(configFile)) fs.unlinkSync(configFile); } catch {}
    });

    // 5. Await startup confirmation or failure (handshake window)
    return new Promise((resolve, reject) => {
      let isSettled = false;
      let startupBuffer = '';

      const cleanupListeners = () => {
        if (timeoutId) clearTimeout(timeoutId);
        proc.stdout.removeListener('data', onData);
        proc.stderr.removeListener('data', onData);
      };

      const closeLogStream = () => {
        try {
          proc.stdout.unpipe(logStream);
          proc.stderr.unpipe(logStream);
          logStream.end();
        } catch {}
      };

      const fail = async (errMsg) => {
        if (isSettled) return;
        isSettled = true;
        cleanupListeners();

        procRecord.hasError = true;
        procRecord.lastError = errMsg;

        // Force kill failed frpc and wait briefly for exit so TCP/proxy session closes cleanly
        const exitedCleanly = await new Promise((done) => {
          let finished = false;
          const finish = (ok) => {
            if (finished) return;
            finished = true;
            done(ok);
          };
          proc.once('exit', () => finish(true));
          try {
            if (proc.exitCode !== null || proc.signalCode !== null) {
              return finish(true);
            }
            proc.kill('SIGTERM');
          } catch {
            return finish(true);
          }
          setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
          }, 250);
          setTimeout(() => finish(false), 600);
        });

        this.processes.delete(numericId);
        try { if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile); } catch {}
        try { if (fs.existsSync(configFile)) fs.unlinkSync(configFile); } catch {}
        closeLogStream();

        try {
          fs.appendFileSync(
            logFile,
            `[System] 启动失败: ${errMsg}${exitedCleanly ? '（已终止本地 frpc 进程）' : '（已发送强制终止信号）'}\n`
          );
        } catch {}

        reject(new Error(errMsg));
      };

      const succeed = () => {
        if (isSettled) return;
        isSettled = true;
        cleanupListeners();
        proc.unref();

        // Keep runtime error watcher on process: if proxy fails at any point, terminate zombie
        const onRuntimeError = (chunk) => {
          const text = chunk.toString().replace(/\u001b\[[0-9;]*m/g, '');
          if (
            text.includes('start error:') ||
            text.includes('启动失败:') ||
            text.includes('启动失败：') ||
            text.includes('already exists') ||
            text.includes('已存在')
          ) {
            console.error(`[frpcManager] Proxy error detected in tunnel ${numericId}: ${text.trim()}`);
            procRecord.hasError = true;
            this.processes.delete(numericId);
            try { if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile); } catch {}
            try { proc.kill('SIGKILL'); } catch {}
            closeLogStream();
          }
        };
        proc.stdout.on('data', onRuntimeError);
        proc.stderr.on('data', onRuntimeError);

        resolve({ status: 'running', pid: proc.pid });
      };

      const onData = (chunk) => {
        const text = chunk.toString().replace(/\u001b\[[0-9;]*m/g, '');
        startupBuffer += text;

        // Check for specific known frpc failure patterns (supports both EN and localized ZH output)
        if (startupBuffer.includes('already exists') || startupBuffer.includes('已存在')) {
          return fail('代理名称已被占用 (proxy already exists)，该隧道可能已在其他设备或云端在线运行');
        }
        if (startupBuffer.includes('port already used') || startupBuffer.includes('端口已被占用')) {
          return fail('远端映射端口已被占用 (port already used)，请更换端口或稍后重试');
        }
        if (
          startupBuffer.includes('authorization failed') ||
          startupBuffer.includes("token in login doesn't match") ||
          startupBuffer.includes('鉴权失败') ||
          startupBuffer.includes('授权失败')
        ) {
          return fail('穿透节点授权失败 (Token 或密钥无效)');
        }
        const startErrMatch = startupBuffer.match(/(?:start error|启动失败|启动访问端失败)[:：]\s*([^\n\r]+)/);
        if (startErrMatch) {
          const detail = startErrMatch[1] ? startErrMatch[1].trim() : '代理启动错误';
          return fail(`代理启动失败: ${detail}`);
        }
        const loginErrMatch = startupBuffer.match(/(?:login to (?:the )?server failed|登录服务端失败)[:：]\s*([^\n\r]+)/);
        if (loginErrMatch) {
          const detail = loginErrMatch[1] ? loginErrMatch[1].trim() : '无法连接至穿透服务器';
          return fail(`节点登录失败: ${detail}`);
        }
        if (
          startupBuffer.includes('connect to server error:') ||
          startupBuffer.includes('连接服务端失败:') ||
          startupBuffer.includes('连接服务端失败：')
        ) {
          return fail('无法连接至穿透节点服务器，请检查节点状态或网络');
        }

        // Check for success pattern (EN & localized ZH)
        if (
          startupBuffer.includes('start proxy success') ||
          startupBuffer.includes('启动隧道成功') ||
          startupBuffer.includes('隧道已成功启动')
        ) {
          return succeed();
        }
      };

      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);

      proc.once('error', (err) => {
        if (!isSettled) {
          fail(`启动 frpc 进程失败: ${err.message}`);
        }
      });

      proc.once('exit', (code) => {
        if (!isSettled) {
          fail(`frpc 进程提前退出 (退出码: ${code})`);
        }
      });

      // Handshake timeout (7.5s) for high-latency / remote node connections
      const timeoutId = setTimeout(() => {
        if (!isSettled) {
          fail('连接穿透节点超时 (7.5 秒未收到节点响应)，请检查节点状态或重试');
        }
      }, 7500);
    });
  }

  stopTunnel(pkgVar, tunnelId) {
    const numericId = Number(tunnelId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new Error('Invalid tunnel ID');
    }

    let pid = null;

    if (this.processes.has(numericId)) {
      const info = this.processes.get(numericId);
      pid = info.pid;
      this.processes.delete(numericId);
      try {
        if (info.proc && !info.proc.killed) {
          info.proc.kill('SIGTERM');
        }
      } catch {}
    } else {
      const pidFile = path.join(pkgVar, 'run', `tunnel_${numericId}.pid`);
      if (fs.existsSync(pidFile)) {
        try {
          pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
        } catch {}
      }
    }

    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (e) {
        // Process might have already terminated
      }

      // Escalate to SIGKILL for that specific PID only if still alive after 1.2s
      const targetPid = pid;
      setTimeout(() => {
        try {
          process.kill(targetPid, 0);
          process.kill(targetPid, 'SIGKILL');
          console.log(`[frpcManager] Force-killed stubborn tunnel ${numericId} (PID: ${targetPid})`);
        } catch {}
      }, 1200);
    } else {
      try {
        execFile('pkill', ['-TERM', '-f', `tunnel_${numericId}.toml`], () => {});
      } catch {}
    }

    // Cleanup PID file and temp config
    try {
      const pidFile = path.join(pkgVar, 'run', `tunnel_${numericId}.pid`);
      if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
    } catch {}

    try {
      const configFile = path.join('/tmp/mslfrp', `tunnel_${numericId}.toml`);
      if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
    } catch {}

    const logFile = path.join(pkgVar, 'logs', `tunnel_${numericId}.log`);
    try {
      if (fs.existsSync(logFile)) {
        fs.appendFileSync(logFile, `=== [${new Date().toLocaleString()}] Tunnel ${numericId} Stopped ===\n`);
      }
    } catch {}

    return { status: 'stopped' };
  }

  stopAll(pkgVar) {
    console.log('[frpcManager] Stopping all running tunnels...');
    for (const [numericId, info] of this.processes.entries()) {
      try {
        if (info.proc && !info.proc.killed) {
          info.proc.kill('SIGTERM');
        }
      } catch {}
      try {
        execFile('pkill', ['-TERM', '-f', `tunnel_${numericId}.toml`], () => {});
      } catch {}
    }
    this.processes.clear();

    const runDir = path.join(pkgVar, 'run');
    if (fs.existsSync(runDir)) {
      try {
        const files = fs.readdirSync(runDir);
        for (const f of files) {
          if (f.startsWith('tunnel_') && f.endsWith('.pid')) {
            const pPath = path.join(runDir, f);
            try {
              const pid = parseInt(fs.readFileSync(pPath, 'utf8').trim(), 10);
              if (pid) process.kill(pid, 'SIGTERM');
            } catch {}
            try { fs.unlinkSync(pPath); } catch {}
          }
        }
      } catch {}
    }

    try {
      execFile('pkill', ['-TERM', '-f', 'tunnel_.*\\.toml'], () => {});
    } catch {}
  }

  hasCachedConfig(pkgVar, tunnelId) {
    const numericId = Number(tunnelId);
    const persistentConfigFile = path.join(pkgVar, 'data', 'configs', `tunnel_${numericId}.toml`);
    return fs.existsSync(persistentConfigFile);
  }

  cleanCachedConfigs(pkgVar) {
    const cfgDir = path.join(pkgVar, 'data', 'configs');
    if (fs.existsSync(cfgDir)) {
      try {
        const files = fs.readdirSync(cfgDir);
        for (const f of files) {
          if (f.endsWith('.toml')) {
            try { fs.unlinkSync(path.join(cfgDir, f)); } catch {}
          }
        }
        console.log('[frpcManager] All persistent cached tunnel configurations cleared');
      } catch (e) {
        console.warn('[frpcManager] Failed to clean cached configs:', e.message);
      }
    }
  }

  getTunnelStatus(pkgVar, tunnelIds = []) {
    const statusMap = {};
    const runDir = path.join(pkgVar, 'run');

    for (const id of tunnelIds) {
      const numericId = Number(id);
      let isRunning = false;
      let pid = null;
      let startTime = null;

      if (this.processes.has(numericId)) {
        const info = this.processes.get(numericId);
        pid = info.pid;
        startTime = info.startTime;
        if (info.hasError) {
          isRunning = false;
        } else {
          try {
            process.kill(pid, 0);
            isRunning = true;
          } catch {
            this.processes.delete(numericId);
          }
        }
      } else if (fs.existsSync(runDir)) {
        const pidFile = path.join(runDir, `tunnel_${numericId}.pid`);
        if (fs.existsSync(pidFile)) {
          try {
            pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
            process.kill(pid, 0);
            isRunning = true;
          } catch {
            try { fs.unlinkSync(pidFile); } catch {}
          }
        }
      }

      statusMap[numericId] = {
        running: isRunning,
        pid: isRunning ? pid : null,
        startTime: isRunning ? startTime : null,
        uptime: isRunning && startTime ? Math.floor((Date.now() - startTime) / 1000) : 0
      };
    }

    return statusMap;
  }

  maskLogContent(text) {
    if (!text || typeof text !== 'string') return '';
    // Mask user token before -<uid>.<tunnel_name>, keeping first 3 and last 3 characters
    return text.replace(/([a-zA-Z0-9_-]{8,64})(?=-\d+\.[a-zA-Z0-9_\-\.]+)/g, (match, token) => {
      if (token.length > 6) {
        return `${token.slice(0, 3)}*****${token.slice(-3)}`;
      }
      return '*****';
    });
  }

  getTunnelLogs(pkgVar, tunnelId, maxLines = 100) {
    const numericId = Number(tunnelId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return '非法的隧道 ID';
    }
    const logFile = path.join(pkgVar, 'logs', `tunnel_${numericId}.log`);
    if (!fs.existsSync(logFile)) {
      return '暂无日志记录。';
    }
    try {
      const content = fs.readFileSync(logFile, 'utf8');
      const lines = content.split('\n');
      const sliced = lines.slice(-maxLines).join('\n');
      return this.maskLogContent(sliced);
    } catch (e) {
      return `读取日志错误: ${e.message}`;
    }
  }
}

module.exports = new FrpcManager();
