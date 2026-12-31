import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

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
      '@rakko/ui-app-hosting',
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
});
