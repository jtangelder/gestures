# Recording & Replaying Device Bugs (`@gestures/devtools`)

The hardest gesture bugs only happen on a user's phone, tablet, or trackpad. `@gestures/devtools` gives you two ways to turn them into deterministic Node tests with zero observer effect and no PII:

1. **Passive DOM trace recording** (`DomTraceRecorder`) to capture what the browser actually dispatched as versioned JSONL.
2. **Canonical `InputFrame` trace replay** (`serializeTrace`, `parseTrace`, `replayTrace`) to replay the exact gesture sequence against `GestureSession` + `createManualClock()` in Vitest.

Install it as a dev dependency:

```bash
pnpm add -D @gestures/devtools
```

## 1. Record raw browser events passively (zero observer effect)

`DomTraceRecorder` uses strictly `{ passive: true }` listeners on pointer, wheel, Safari `GestureEvent`, `dragstart`, `selectstart`, and `contextmenu` events — never `touchstart`/`touchmove`/`touchend`, so it won't interfere with VoiceOver click handling or compositor scrolling. Use `recorder.size` to read the buffered entry count in O(1) without copying `entries()`.

```ts
import { DomTraceRecorder } from '@gestures/devtools';

const recorder = new DomTraceRecorder({ maxEntries: 4096 });
const stop = recorder.start(stageEl);

// When the user clicks "Export bug trace":
stop();
const jsonl = recorder.exportJsonl({ surface: 'canvas', count: recorder.size });
```

> **Two distinct JSONL formats:** `DomTraceRecorder.exportJsonl()` outputs raw DOM event records (`DomTraceEntry`) for inspection. `parseTrace()` and `replayTrace()` consume canonical `InputFrame` JSONL produced by `serializeTrace()`.

## 2. Capture & replay canonical `InputFrame` traces in Vitest

Pass `onFrame` to `attachSurface()` (or `attach()`) to record the normalized frames entering your gesture tree, then serialize them with `serializeTrace()` (which strips `nativeEvent` automatically):

```ts
import type { InputFrame } from '@gestures/core';
import { attachSurface, simultaneous } from '@gestures/dom';
import { serializeTrace } from '@gestures/devtools/trace';
import { pan, pinch } from '@gestures/recognizers';

const frames: InputFrame[] = [];

const handle = attachSurface(stageEl, {
  onFrame: (frame) => frames.push(frame),
  gestures: simultaneous(pan({ onChange: onPanChange }), pinch({ onChange: onPinchChange })),
});

// Download or attach to a bug report:
const jsonl = serializeTrace(frames);
```

Now drop that JSONL into a fast, deterministic Vitest unit test using `@gestures/core` and `@gestures/core/testing` (install `@gestures/core` as a dev dependency if you don't already import it directly):

```ts
import { GestureSession, simultaneous } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace } from '@gestures/devtools/trace';
import { pan, pinch } from '@gestures/recognizers';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('reproduces reported trackpad + touch sequence', () => {
  const jsonl = readFileSync('fixtures/reported-bug.jsonl', 'utf8');
  const frames = parseTrace(jsonl, { mode: 'strict' });

  const clock = createManualClock(frames[0]?.timeStamp ?? 0);
  const events: string[] = [];

  const session = new GestureSession({
    clock,
    metrics: { width: 800, height: 600 },
    gestures: simultaneous(
      pan({ onChange: (e) => events.push(`pan:${Math.round(e.totalX)}`) }),
      pinch({ onChange: (e) => events.push(`pinch:${e.scale.toFixed(2)}`) }),
    ),
  });

  replayTrace(frames, session, clock, { flushMs: 500 });

  expect(events.length).toBeGreaterThan(0);
});
```

`parseTrace(jsonl, { mode: 'strict' })` validates schema version, frame kind (`direct`, `indirect`, `semantic`), finite timestamps, and required per-kind fields — throwing `TraceParseError` with the exact line number if a fixture is malformed. Passing `{ flushMs: 500 }` advances the manual clock after the last frame so pending `hold()` or double-`tap()` timers settle cleanly.
