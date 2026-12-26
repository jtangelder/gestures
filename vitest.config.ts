import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const root = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@gestures/core/algebra': resolve(root, 'packages/core/src/algebra.ts'),
      '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
      '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
      '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
      '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
      '@gestures/physics/motion': resolve(root, 'packages/physics/src/motion.ts'),
      '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
      '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
      '@gestures/dom/projectors': resolve(root, 'packages/dom/src/projectors.ts'),
      '@gestures/dom/helpers': resolve(root, 'packages/dom/src/helpers.ts'),
      '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
      '@gestures/react': resolve(root, 'packages/react/src/index.ts'),
      '@gestures/devtools/trace': resolve(root, 'packages/devtools/src/trace.ts'),
      '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
    },
  },
  test: {
    restoreMocks: true,
    include: ['packages/**/test/**/*.test.{ts,tsx}', 'tests/fuzz/**/*.test.ts', 'tests/node/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.{ts,tsx}'],
      exclude: [
        '**/*.test.ts',
        // Exclude pure re-export barrels
        'packages/core/src/index.ts',
        'packages/physics/src/index.ts',
        'packages/recognizers/src/index.ts',
        'packages/dom/src/index.ts',
        'packages/react/src/index.ts',
        'packages/devtools/src/index.ts',
      ],
      reporter: ['text', 'json-summary'],
      thresholds: {
        lines: 85,
        'packages/core/src/**/*.ts': {
          branches: 90,
        },
        'packages/physics/src/**/*.ts': {
          branches: 90,
        },
      },
    },
  },
});
