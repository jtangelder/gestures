# @gestures/devtools

Zero-PII JSONL trace recording (`DomTraceRecorder`) and deterministic replay (`serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`) for `@gestures`.

## Install

```bash
pnpm add -D @gestures/devtools
```

## Subpaths

- `@gestures/devtools` — `DomTraceRecorder`, `DomTraceEntry`, plus `serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`
- `@gestures/devtools/trace` — Pure ES2022 zero-DOM Node/CI entrypoint (`serializeTrace`, `parseTrace`, `replayTrace`, `TraceParseError`)

## Formats

`@gestures/devtools` produces two distinct JSONL formats:

- **`DomTraceRecorder.exportJsonl()`** — raw browser DOM event records (`DomTraceEntry`) for passive inspection.
- **`serializeTrace()` / `parseTrace()` / `replayTrace()`** — canonical `InputFrame[]` JSONL captured via `onFrame` for deterministic Node/Vitest replay.

## Examples

### 1. Passive DOM event trace (browser)

```ts
import { DomTraceRecorder } from '@gestures/devtools';

const recorder = new DomTraceRecorder({ maxEntries: 5000 });
const stop = recorder.start(stageEl);
// ... later:
stop();
// Check recorded count in O(1) without copying via recorder.size
const count = recorder.size;
const domJsonl = recorder.exportJsonl({ surface: 'canvas', count });
```

### 2. Canonical `InputFrame` replay (Vitest / Node)

Capture normalized frames in the browser with `onFrame` and `serializeTrace(frames)`:

```ts
import type { InputFrame } from '@gestures/core';
import { attachSurface } from '@gestures/dom';
import { serializeTrace } from '@gestures/devtools/trace';

const frames: InputFrame[] = [];
attachSurface(stageEl, {
  onFrame: (frame) => frames.push(frame),
  gestures,
});
const frameJsonl = serializeTrace(frames);
```

Then replay the fixture deterministically with `@gestures/core/testing`:

```ts
import { GestureSession } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace } from '@gestures/devtools/trace';

const replayed = parseTrace(frameJsonl, { mode: 'strict' });
const clock = createManualClock(replayed[0]?.timeStamp ?? 0);
const session = new GestureSession({ clock, metrics: { width: 800, height: 600 }, gestures });
replayTrace(replayed, session, clock, { flushMs: 500 });
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
