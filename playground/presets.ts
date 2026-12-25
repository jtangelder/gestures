import type { TouchActionMode } from '@gestures/dom';
import type { EdgeSide, PanAxis } from '@gestures/recognizers';

export interface PlaygroundConfig {
  preset: string;
  // Sensors & engine
  pointerTouch: boolean;
  pointerPen: boolean;
  pointerMouse: boolean;
  enableTrackpad: boolean;
  enableWebKitGesture: boolean;
  enableForceTouch: boolean;
  enableA11y: boolean;
  enablePalmGuard: boolean;
  schedule: 'sync' | 'raf';
  touchActionMode: TouchActionMode;
  preservePinchZoom: boolean;
  // Tap
  enableSingleTap: boolean;
  enableDoubleTap: boolean;
  exclusiveDoubleTap: boolean;
  enableTwoFingerTap: boolean;
  // Hold
  enableHold: boolean;
  holdDelayMs: number;
  holdHighlightMs: number;
  sequenceHoldToPan: boolean;
  // Pan & Swipe
  enablePan: boolean;
  panAxis: PanAxis;
  panPointers: number;
  panBreakoutPx: number;
  panSimultaneousMulti: boolean;
  enableSwipe: boolean;
  // Multi-touch & Canvas
  enablePinch: boolean;
  enableRotate: boolean;
  pinchRotateSimultaneous: boolean;
  enableTransform: boolean;
  enableQuickScale: boolean;
  // Edge
  enableEdge: boolean;
  edgeSide: EdgeSide;
}

export interface PresetDef {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly patch: Partial<PlaygroundConfig>;
}

export const BASE_CONFIG: PlaygroundConfig = {
  preset: 'all',
  pointerTouch: true,
  pointerPen: true,
  pointerMouse: true,
  enableTrackpad: true,
  enableWebKitGesture: true,
  enableForceTouch: true,
  enableA11y: true,
  enablePalmGuard: false,
  schedule: 'sync',
  touchActionMode: 'auto',
  preservePinchZoom: false,
  enableSingleTap: true,
  enableDoubleTap: true,
  exclusiveDoubleTap: true,
  enableTwoFingerTap: false,
  enableHold: true,
  holdDelayMs: 400,
  holdHighlightMs: 100,
  sequenceHoldToPan: false,
  enablePan: true,
  panAxis: 'both',
  panPointers: 1,
  panBreakoutPx: 36,
  panSimultaneousMulti: false,
  enableSwipe: true,
  enablePinch: true,
  enableRotate: true,
  pinchRotateSimultaneous: true,
  enableTransform: false,
  enableQuickScale: true,
  enableEdge: false,
  edgeSide: 'left',
};

export const PRESETS: readonly PresetDef[] = [
  {
    id: 'all',
    label: 'All Gestures (Default)',
    shortLabel: 'All Gestures',
    description: 'Pan, Swipe, Pinch+Rotate, Exclusive Double/Single Tap, 2-Stage Hold, QuickScale, Trackpad & Keyboard.',
    patch: {},
  },
  {
    id: 'carousel',
    label: 'Horizontal Carousel (Strict pan-y)',
    shortLabel: 'Carousel (pan-y)',
    description: 'Horizontal pan + left/right swipe with strict touch-action: pan-y preserving iOS vertical scroll.',
    patch: {
      panAxis: 'x',
      preservePinchZoom: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
    },
  },
  {
    id: 'carousel-wcag',
    label: 'Horizontal Carousel (WCAG Zoom)',
    shortLabel: 'Carousel + Zoom',
    description: 'Horizontal pan with preservePinchZoom: true -> touch-action: pan-y pinch-zoom (WCAG 1.4.4 opt-in).',
    patch: {
      panAxis: 'x',
      preservePinchZoom: true,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
    },
  },
  {
    id: 'drawer',
    label: 'Vertical Pull Sheet (pan-x)',
    shortLabel: 'Pull Sheet',
    description: 'Vertical pan + up/down swipe setting touch-action: pan-x so horizontal gestures stay native.',
    patch: {
      panAxis: 'y',
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
    },
  },
  {
    id: 'sticky-rail',
    label: 'Sticky-Rail Pan + 36px Breakout',
    shortLabel: 'Sticky-Rail Lock',
    description: 'Locks to dominant X or Y rail on drag start, unlocks to 2D at 36px orthogonal pull, and swipes on fast release.',
    patch: {
      panAxis: 'lock',
      panBreakoutPx: 36,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
    },
  },
  {
    id: 'feed-card',
    label: 'Feed Card (Tap + 2-Stage Hold)',
    shortLabel: 'Feed Card',
    description: 'touch-action: manipulation (scrolls and pinch-zooms freely); tests exclusive(doubleTap, singleTap) and 100ms highlight + 400ms hold.',
    patch: {
      enablePan: false,
      enableSwipe: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableTrackpad: false,
    },
  },
  {
    id: 'canvas-transform',
    label: '2D Canvas (Unified transform)',
    shortLabel: '2D Transform',
    description: 'Pre-clamped focal camera transform: pan + pinch + rotate + trackpad + keyboard with zero zoom-limit drift.',
    patch: {
      enableTransform: true,
      enablePan: false,
      enableSwipe: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
      schedule: 'raf',
    },
  },
  {
    id: 'map-simultaneous',
    label: '2D Map (Simultaneous Pan+Swipe+Pinch+Rotate)',
    shortLabel: '2D Map',
    description: 'simultaneous(pan, swipe, pinch, rotate) + 2-finger tap with rAF move coalescing.',
    patch: {
      panSimultaneousMulti: true,
      enableTwoFingerTap: true,
      enableHold: false,
      schedule: 'raf',
    },
  },
  {
    id: 'hold-drag',
    label: 'Hold-then-Drag (sequence(hold, pan+swipe))',
    shortLabel: 'Hold → Drag',
    description: 'Hold 400ms to activate pan + swipe seamlessly mid-contact via onActivate() without lifting finger.',
    patch: {
      sequenceHoldToPan: true,
      enableDoubleTap: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
    },
  },
  {
    id: 'edge-drawer',
    label: 'Left Edge Swipe + Tap',
    shortLabel: 'Edge Swipe',
    description: 'Drag inward from the left edge of the stage (safe-area aware) to pull open a drawer.',
    patch: {
      enableEdge: true,
      edgeSide: 'left',
      enablePan: false,
      enableSwipe: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
      enableHold: false,
      enableDoubleTap: false,
    },
  },
  {
    id: 'zoom-only',
    label: 'Zoom Only (Pinch + QuickScale + Trackpad)',
    shortLabel: 'Zoom Only',
    description: '2-finger pinch, 1-finger tap-and-a-half QuickScale, and trackpad/Safari smooth pinch.',
    patch: {
      enableSingleTap: false,
      enableDoubleTap: false,
      enableHold: false,
      enablePan: false,
      enableSwipe: false,
      enableRotate: false,
    },
  },
  {
    id: 'stylus-palm',
    label: 'Stylus + PalmGuard Surface',
    shortLabel: 'Stylus + PalmGuard',
    description: 'Wraps pan + swipe with PalmGuard: rejects >90px palm touches and touch contacts during pen + 300ms cooldown.',
    patch: {
      enablePalmGuard: true,
      enableDoubleTap: false,
      enableHold: false,
      enablePinch: false,
      enableRotate: false,
      enableQuickScale: false,
    },
  },
];

export function configForPreset(id: string): PlaygroundConfig {
  const found = PRESETS.find((p) => p.id === id);
  return { ...BASE_CONFIG, ...(found?.patch ?? {}), preset: found ? found.id : 'custom' };
}

export function readEnvRows(): readonly (readonly [string, string])[] {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return [['Environment', 'SSR / non-DOM runtime']];
  }
  const mq = (q: string) =>
    typeof window.matchMedia === 'function' ? window.matchMedia(q).matches : false;
  const tokens = ['auto', 'manipulation', 'pan-x', 'pan-y', 'pan-x pinch-zoom', 'pan-y pinch-zoom', 'none'];
  const unsupported = tokens.filter(
    (t) => !(typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('touch-action', t)),
  );
  const elProto = typeof Element !== 'undefined' ? Element.prototype : null;
  const hasZoom = elProto !== null && 'currentCSSZoom' in elProto;
  const hasMoveBefore = elProto !== null && 'moveBefore' in elProto;
  const hasOverflow5 =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('selector(::scroll-button(right))');
  const vv = window.visualViewport;
  const hasVK = typeof navigator !== 'undefined' && 'virtualKeyboard' in navigator;
  const hasDocPiP = 'documentPictureInPicture' in window;
  return [
    ['Viewport / DPR', `${window.innerWidth} × ${window.innerHeight} @ ${(window.devicePixelRatio || 1).toFixed(2)}x`],
    ['VisualViewport', vv ? `${Math.round(vv.width)} × ${Math.round(vv.height)} @ ${vv.scale.toFixed(2)}x` : 'Unavailable'],
    ['VirtualKeyboard API', hasVK ? 'Supported' : 'Fallback (VisualViewport)'],
    ['Max Touch Points', String(navigator.maxTouchPoints ?? 0)],
    ['Pointer / Hover', `${mq('(pointer: coarse)') ? 'coarse' : mq('(pointer: fine)') ? 'fine' : 'none'} · hover=${mq('(any-hover: hover)')}`],
    ['Reduced Motion', mq('(prefers-reduced-motion: reduce)') ? 'reduce' : 'no-preference'],
    ['getCoalescedEvents()', typeof PointerEvent !== 'undefined' && 'getCoalescedEvents' in PointerEvent.prototype ? 'Supported' : 'Unsupported'],
    ['WebKit GestureEvent', 'GestureEvent' in window ? 'Present (Safari/WebKit)' : 'Not present'],
    ['currentCSSZoom', hasZoom ? 'Native' : 'Flat-tree fallback'],
    ['Element.moveBefore()', hasMoveBefore ? 'Supported' : 'Not supported'],
    ['Document PiP', hasDocPiP ? 'Supported' : 'Not supported'],
    ['CSS Overflow 5', hasOverflow5 ? '::scroll-button / ::scroll-marker' : 'Not supported'],
    ['CSS touch-action', unsupported.length === 0 ? 'All core tokens supported' : `Missing: ${unsupported.join(', ')}`],
  ];
}
