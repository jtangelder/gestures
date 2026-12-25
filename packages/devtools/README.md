# @gestures/devtools

Deterministic JSONL `TraceLog` serialization and replay, passive `DomTraceRecorder` with 13 cross-browser anomaly detectors (`parseDomTrace`, `analyzeAnomalies`), and WCAG / `touch-action` `auditSurface()` diagnostics for `@gestures`.

## Install

```bash
pnpm add -D @gestures/devtools
```

## Subpaths

- `@gestures/devtools` — `DomTraceRecorder`, `auditSurface`, plus all trace replay and anomaly analysis helpers
- `@gestures/devtools/trace` — Pure ES2022 zero-DOM Node/CI entrypoint (`serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`, `parseDomTrace`, `analyzeAnomalies`)

## Example

```ts
import { auditSurface, DomTraceRecorder } from '@gestures/devtools';
import { analyzeAnomalies, parseDomTrace } from '@gestures/devtools/trace';

const warnings = auditSurface(stageEl);
const recorder = new DomTraceRecorder({ maxEntries: 5000 });
const stop = recorder.start(stageEl);
// ... later:
stop();
const { entries } = parseDomTrace(recorder.exportJsonl());
const anomalies = analyzeAnomalies(entries);
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
