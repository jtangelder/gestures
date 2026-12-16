# @gestures/lit

Thin Shadow DOM- and `moveBefore()`-safe Lit (`>=3`) `GestureController` for `@gestures/dom`.

## Install

```bash
pnpm add @gestures/lit @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```ts
import { LitElement, html } from 'lit';
import { standardPlugins, standardSensors } from '@gestures/dom';
import { GestureController } from '@gestures/lit';
import { pinch } from '@gestures/recognizers';

export class ZoomBox extends LitElement {
  readonly gestures = new GestureController(this, {
    sensors: standardSensors(),
    plugins: standardPlugins(),
    gestures: [pinch({ onMove: (e) => console.log(e.scale) })],
  });

  connectedMoveCallback() {
    this.gestures.hostMoved();
  }

  adoptedCallback() {
    this.gestures.hostAdopted();
  }

  override render() {
    return html`<slot></slot>`;
  }
}
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
