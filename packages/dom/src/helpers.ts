export {
  observeDevicePixelRatio,
  observeReducedMotion,
  onScrollEnd,
  regrabAnimation,
  releaseAnimation,
  scrubAnimation,
} from './motion.js';
export { bindDismiss } from './sensors/a11y.js';
export { requestSmartPointerLock } from './sensors/pointer-lock.js';
export { dismissKeyboardWithoutJump, focusInputSynchronously } from './viewport-stabilizer.js';
export {
  createDelegatedInkBridge,
  type DelegatedInkBridge,
  type DelegatedInkBridgeOptions,
  type NavigatorInkLike,
} from './ink.js';
export { isPointInOrNearActiveSelection, type SelectionHitOptions } from './selection.js';
