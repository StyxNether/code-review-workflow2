import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageDir, '../..');

export default {
  resolve: {
    alias: {
      '@cra2/protocol': path.join(repoRoot, 'vendor/agent-protocol/src/index.ts'),
      '@cra2/core': path.join(repoRoot, 'vendor/agent-core/src/index.ts'),
      '@crw2/workflow/protocol': path.join(repoRoot, 'packages/workflow/src/protocol.ts'),
      '@crw2/workflow': path.join(repoRoot, 'packages/workflow/src/index.ts'),
      '@crw2/server': path.join(repoRoot, 'packages/server/src/index.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: [path.join(repoRoot, 'scripts/vitest-setup-no-network.ts')],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
};
