# @gestures/devtools

Zero-PII JSONL trace recording (`DomTraceRecorder`) and deterministic replay (`serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`) for `@gestures`.

## Install

```bash
pnpm add -D @gestures/devtools
```

## Subpaths

- `@gestures/devtools` — `DomTraceRecorder`, `DomTraceEntry`, plus `serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`
- `@gestures/devtools/trace` — Pure ES2022 zero-DOM Node/CI entrypoint (`serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`)

## Example

```ts
import { DomTraceRecorder } from '@gestures/devtools';

const recorder = new DomTraceRecorder({ maxEntries: 5000 });
const stop = recorder.start(stageEl);
// ... later:
stop();
const jsonl = recorder.exportJsonl({ surface: 'canvas' });
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
