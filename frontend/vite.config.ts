import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

function resolveAppVersion(): string {
  const envVer = (process.env.VITE_APP_VERSION || process.env.APP_VERSION || '').trim();
  if (envVer) {
    return envVer.replace(/^v/i, '');
  }

  try {
    const manifestPath = path.resolve(__dirname, '../manifest');
    if (fs.existsSync(manifestPath)) {
      const content = fs.readFileSync(manifestPath, 'utf8');
      const match = content.match(/^version=(.+)$/m);
      if (match && match[1]) {
        return match[1].trim().replace(/^v/i, '');
      }
    }
  } catch {}

  try {
    const pkgPath = path.resolve(__dirname, './package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.version) {
        return String(pkg.version).trim().replace(/^v/i, '');
      }
    }
  } catch {}

  return '1.2.3';
}

export default defineConfig({
  base: '/app/mslfrp/',
  define: {
    __APP_VERSION__: JSON.stringify(resolveAppVersion())
  },
  plugins: [
    tailwindcss(),
    vue()
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  build: {
    outDir: '../app/ui/dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000
  }
});
