/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Acyclic capability graph required by CONSTRAINTS.md.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'pure-core-no-upward-deps',
      severity: 'error',
      comment: '@gestures/core must not depend on any other workspace package.',
      from: { path: '^packages/core/src/' },
      to: { path: '^packages/(?!core/)' },
    },
    {
      name: 'pure-physics-standalone',
      severity: 'error',
      comment: '@gestures/physics must remain standalone with zero internal dependencies.',
      from: { path: '^packages/physics/src/' },
      to: { path: '^packages/(?!physics/)' },
    },
    {
      name: 'pure-recognizers-core-only',
      severity: 'error',
      comment: '@gestures/recognizers may only depend on @gestures/core.',
      from: { path: '^packages/recognizers/src/' },
      to: { path: '^packages/(?!recognizers/|core/)' },
    },
    {
      name: 'dom-core-only',
      severity: 'error',
      comment: '@gestures/dom may depend only on @gestures/core.',
      from: { path: '^packages/dom/src/' },
      to: { path: '^packages/(?!dom/|core/)' },
    },
    {
      name: 'react-allowed-deps',
      severity: 'error',
      comment: '@gestures/react may depend only on @gestures/{core,dom,recognizers}.',
      from: { path: '^packages/react/src/' },
      to: { path: '^packages/(?!react/|core/|dom/|recognizers/)' },
    },
    {
      name: 'devtools-allowed-deps',
      severity: 'error',
      comment: '@gestures/devtools may depend only on @gestures/core.',
      from: { path: '^packages/devtools/src/' },
      to: { path: '^packages/(?!devtools/|core/)' },
    },
    {
      name: 'devtools-trace-pure',
      severity: 'error',
      comment: '@gestures/devtools/trace must stay pure ES2022 with zero DOM module imports.',
      from: { path: '^packages/devtools/src/(?:trace|trace-log|analysis)\\.ts$' },
      to: { path: '^packages/devtools/src/(?:dom-recorder|warnings|index)\\.ts$' },
    },
    {
      name: 'no-external-runtime-deps',
      severity: 'error',
      comment: 'Only @gestures/react may import react; all other packages must have zero external runtime imports.',
      from: { path: '^packages/(?!react/)[^/]+/src/' },
      to: { path: '(?:^|/)node_modules/' },
    },
    {
      name: 'react-external-deps-only-react',
      severity: 'error',
      comment: '@gestures/react may only import react as an external runtime dependency.',
      from: { path: '^packages/react/src/' },
      to: {
        path: '(?:^|/)node_modules/',
        pathNot: '(?:^|/)node_modules/(?:react|@types/react)(?:/|$)',
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.typedoc.json' },
    exclude: { path: '(?:^|/)test/|\\.test\\.ts$|/dist/' },
  },
};
