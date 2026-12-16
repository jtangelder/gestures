import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const root = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
      '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
      '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
      '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
      '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
      '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
      '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
      '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
      '@gestures/react': resolve(root, 'packages/adapters/react/src/index.ts'),
      '@gestures/vue': resolve(root, 'packages/adapters/vue/src/index.ts'),
      '@gestures/svelte': resolve(root, 'packages/adapters/svelte/src/index.ts'),
      '@gestures/solid': resolve(root, 'packages/adapters/solid/src/index.ts'),
      '@gestures/angular': resolve(root, 'packages/adapters/angular/src/index.ts'),
      '@gestures/lit': resolve(root, 'packages/adapters/lit/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'tests/fuzz/**/*.test.ts', 'tests/node/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'packages/adapters/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        // Exclude pure re-export barrels only; keep packages/dom/src/index.ts and all 6 adapter index.ts files measured!
        'packages/core/src/index.ts',
        'packages/physics/src/index.ts',
        'packages/recognizers/src/index.ts',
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
