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
    environment: 'node',
    include: ['tests/ios/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 540_000,
  },
});
