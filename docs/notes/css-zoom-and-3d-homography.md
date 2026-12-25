# Why `offsetX/Y` and `DOMMatrix.inverse()` fail under CSS `zoom` and 3D `perspective()`

Mapping a pointer's `(clientX, clientY)` onto a transformed canvas works fine with `clientX - rect.left` — right up until a page uses CSS `zoom`, `rotateX()`/`perspective()`, SVG, or a singular `scaleZ(0)` layer.

## What breaks

1. **Hot-path `getBoundingClientRect()` hurts INP.** Calling `getBoundingClientRect()` or `getComputedStyle()` inside `pointermove` or `wheel` forces synchronous style and layout work on the hottest interaction path.
2. **Naive `DOMMatrix.inverse().transformPoint(x, y, 0)` breaks under 3D `perspective()`.** Dropping straight into 3D inverse math does not project the viewer's screen ray onto the element's `z = 0` plane — and singular matrices like `scaleZ(0)` return `NaN`.
3. **CSS `zoom` splits coordinate spaces across engines.** `offsetX`/`offsetY` are scaled by CSS `zoom`, and engines without `Element.currentCSSZoom` (e.g. Safari < 26.4) return **unscaled** `getBoundingClientRect()` coordinates while `clientX`/`clientY` are zoom-scaled.
4. **Individual CSS transform properties throw in `new DOMMatrix(...)`.** Real browsers throw a `SyntaxError` if you feed values like `translate: 10px 20px 30px`, `rotate: y 45deg`, or `scale: 2 1.5 0.5` straight into `DOMMatrix`, because its string parser only understands `transform` function syntax.

## How `@gestures` handles it

In [`packages/dom/src/projectors/homography.ts`](../../packages/dom/src/projectors/homography.ts):

- `planarHomographyProjector()` drops row 3 and column 3 of the cached 4×4 column-major transform matrix into a 3×3 planar homography `H` and inverts it via its adjugate on cold boundaries (`attach`, resize, settled scroll) — **zero** layout or style reads inside `pointermove` or `wheel`.
- Guards prevent bad projections: `|det(H)| > 1e-9`, homogeneous denominator `|s| > 1e-9`, and forward depth `w_fwd > 1e-6`.
- Reads native `Element.currentCSSZoom` when available, with a flat-tree ancestor `zoom` walk fallback when it is not.
- Parses individual `translate`, `rotate`, and `scale` properties safely instead of passing raw strings into `new DOMMatrix(...)`.

For 2D untransformed surfaces, `elementProjector()` simply caches `rect.left`/`rect.top` on cold boundaries; for letterboxed `<video>` or `<img>` streams, `contentRectProjector()` rejects gutter starts and clamps active drags.

See also: [ADR 0006: Right-Handed Physical Space, Orthogonal WritingMode, and 3x3 Planar Homography](../adr/0006-coordinate-spaces-and-homography.md).
