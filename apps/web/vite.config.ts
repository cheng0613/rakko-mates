import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    exclude: [
      '@rakko/contracts',
      '@rakko/design-system',
      '@rakko/ui-host-sdk',
      '@rakko/ui-orca',
      '@rakko/ui-session',
      '@rakko/ui-workflow',
      '@rakko/ui-knowledge',
      '@rakko/ui-settings-team',
      '@rakko/ui-app-hosting',
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    fs: {
      strict: true,
      allow: [
        path.join(REPO_ROOT, 'apps', 'web'),
        path.join(REPO_ROOT, 'packages'),
        path.join(REPO_ROOT, 'node_modules'),
      ],
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem}',
        '**/.git/**',
        '**/.rakko-data/**',
        '**/local_access_token',
        '**/*.sqlite*',
        '**/*.dpapi',
      ],
    },
    proxy: {
      '/ws': {
        target: `http://127.0.0.1:${process.env.RAKKO_PORT || '3741'}`,
        ws: true,
        changeOrigin: true,
      },
      '/healthz': {
        target: `http://127.0.0.1:${process.env.RAKKO_PORT || '3741'}`,
        changeOrigin: true,
      },
    },
  },
});
