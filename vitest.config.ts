import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const workspaceAliases = {
  '@pariksha/shared-config': path.join(rootDir, 'backend/packages/shared-config/src/index.ts'),
  '@pariksha/contracts': path.join(rootDir, 'backend/packages/contracts/src/index.ts'),
  '@pariksha/observability': path.join(rootDir, 'backend/packages/observability/src/index.ts'),
  '@pariksha/database': path.join(rootDir, 'backend/packages/database/src/index.ts'),
  '@pariksha/event-utils': path.join(rootDir, 'backend/packages/event-utils/src/index.ts'),
  '@pariksha/allocation-worker': path.join(
    rootDir,
    'backend/workers/allocation-worker/src/index.ts',
  ),
  '@pariksha/admit-card-worker': path.join(
    rootDir,
    'backend/workers/admit-card-worker/src/index.ts',
  ),
  '@pariksha/scanning-worker': path.join(rootDir, 'backend/workers/scanning-worker/src/index.ts'),
  '@pariksha/scoring-worker': path.join(rootDir, 'backend/workers/scoring-worker/src/index.ts'),
};

export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      {
        resolve: { alias: workspaceAliases },
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve: { alias: workspaceAliases },
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        resolve: { alias: workspaceAliases },
        test: {
          name: 'scenarios',
          include: ['tests/scenarios/**/*.test.ts'],
          environment: 'node',
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
