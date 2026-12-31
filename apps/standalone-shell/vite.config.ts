import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const VALID_MODULES = new Set(['orca', 'app-hosting', 'knowledge']);
const rawModule = (process.env.RAKKO_STANDALONE_MODULE ?? 'orca').trim().toLowerCase();
const activeModule = VALID_MODULES.has(rawModule) ? rawModule : 'orca';

export default defineConfig({
  plugins: [react()],
  define: {
    __RAKKO_STANDALONE_MODULE__: JSON.stringify(activeModule),
  },
  resolve: {
    alias: {
      'virtual:rakko-standalone-module': path.resolve(
        import.meta.dirname,
        'src',
        'modules',
        `${activeModule}.tsx`,
      ),
    },
  },
  optimizeDeps: {
    exclude: [
      '@rakko/contracts',
      '@rakko/design-system',
      '@rakko/ui-host-sdk',
      '@rakko/ui-orca',
      '@rakko/ui-app-hosting',
      '@rakko/ui-knowledge',
    ],
  },
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist', activeModule),
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5179,
    fs: {
      strict: true,
      allow: [
        path.join(REPO_ROOT, 'apps', 'standalone-shell'),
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
  },
});
