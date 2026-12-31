import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageDir, '../..');

/**
 * Optional Vite dev API proxy: start `crw2 serve --port <port>` and run
 * `CRW2_WEB_API_TARGET=http://127.0.0.1:<port> pnpm --filter @crw2/web dev`.
 * The target Origin is forwarded so the loopback server's Host/Origin checks
 * accept proxied requests from the dev server origin.
 */
const apiTarget = process.env.CRW2_WEB_API_TARGET?.trim();
const apiProxy =
  apiTarget !== undefined && apiTarget.length > 0
    ? {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          configure(proxy: {
            on(
              event: 'proxyReq',
              listener: (proxyReq: { setHeader(name: string, value: string): void }) => void,
            ): void;
          }) {
            proxy.on('proxyReq', (proxyReq) => {
              try {
                proxyReq.setHeader('origin', new URL(apiTarget).origin);
              } catch {
                // Invalid target URL: Vite surfaces the proxy error itself.
              }
            });
          },
        },
      }
    : undefined;

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@crw2/workflow/protocol': path.join(repoRoot, 'packages/workflow/src/protocol.ts'),
      '@cra2/protocol': path.join(repoRoot, 'vendor/agent-protocol/src/index.ts'),
    },
  },
  ...(apiProxy !== undefined ? { server: { proxy: apiProxy } } : {}),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
});
