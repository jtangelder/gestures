# @gestures/angular

Thin, zoneless- and SSR-safe Angular (`>=19`) `injectGestures()` adapter for `@gestures/dom`.

## Install

```bash
pnpm add @gestures/angular @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```ts
import { Component, ElementRef, viewChild } from '@angular/core';
import { injectGestures } from '@gestures/angular';
import { standardPlugins, standardSensors } from '@gestures/dom';
import { pan } from '@gestures/recognizers';

@Component({ selector: 'app-stage', template: '<div #stage></div>' })
export class StageComponent {
  readonly stage = viewChild<ElementRef<HTMLElement>>('stage');
  readonly gestures = injectGestures(() => this.stage()?.nativeElement, {
    sensors: standardSensors(),
    plugins: standardPlugins(),
    gestures: [pan({ axis: 'both' })],
  });
}
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
