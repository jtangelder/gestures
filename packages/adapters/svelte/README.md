# @gestures/svelte

Thin Svelte 5 `use:gestures` action for `@gestures/dom`.

## Install

```bash
pnpm add @gestures/svelte @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```svelte
<script lang="ts">
  import { standardPlugins, standardSensors } from '@gestures/dom';
  import { pan } from '@gestures/recognizers';
  import { gestures } from '@gestures/svelte';
</script>

<div use:gestures={{ sensors: standardSensors(), plugins: standardPlugins(), gestures: [pan({ axis: 'x' })] }} />
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
