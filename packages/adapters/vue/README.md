# @gestures/vue

Thin Vue 3 (`>=3.4`) `useGestures()` composable and `v-gesture` directive for `@gestures/dom`.

## Install

```bash
pnpm add @gestures/vue @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```ts
import { ref } from 'vue';
import { standardPlugins, standardSensors } from '@gestures/dom';
import { pan } from '@gestures/recognizers';
import { useGestures } from '@gestures/vue';

const target = ref<HTMLElement | null>(null);
useGestures(target, () => ({
  sensors: standardSensors(),
  plugins: standardPlugins(),
  gestures: [pan({ axis: 'x', onMove: (e) => console.log(e.deltaX) })],
}));
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
