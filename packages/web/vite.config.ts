import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageDir, '../..');

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@crw2/workflow/protocol': path.join(repoRoot, 'packages/workflow/src/protocol.ts'),
      '@cra2/protocol': path.join(repoRoot, 'vendor/agent-protocol/src/index.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
});
