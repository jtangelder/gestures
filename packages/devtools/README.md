# @gestures/devtools

Deterministic JSONL `TraceLog` serialization and replay, passive `DomTraceRecorder`, and WCAG / `touch-action` `auditSurface()` diagnostics for `@gestures`.

## Install

```bash
pnpm add -D @gestures/devtools
```

## Example

```ts
import { auditSurface, DomTraceRecorder, serializeTrace } from '@gestures/devtools';

const warnings = auditSurface(stageEl);
const recorder = new DomTraceRecorder();
recorder.start(stageEl);
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
