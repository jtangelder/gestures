export type FuzzPointerKind = 'touch' | 'pen' | 'mouse';

export interface CoalescedPoint {
  readonly x: number;
  readonly y: number;
  /** Offset in ms BEFORE the outer move timestamp (positive => earlier). */
  readonly leadMs: number;
}

export type TraceAction =
  | {
      readonly kind: 'down';
      readonly id: number;
      readonly x: number;
      readonly y: number;
      readonly pointerType: FuzzPointerKind;
      readonly button?: number;
      readonly buttons?: number;
      readonly pressure?: number;
      readonly isPrimary?: boolean;
    }
  | {
      readonly kind: 'move';
      readonly id: number;
      readonly x: number;
      readonly y: number;
      readonly pointerType?: FuzzPointerKind;
      readonly buttons?: number;
      readonly pressure?: number;
      readonly coalesced?: readonly CoalescedPoint[];
    }
  | {
      readonly kind: 'up';
      readonly id: number;
      readonly x?: number;
      readonly y?: number;
      readonly pointerType?: FuzzPointerKind;
      readonly button?: number;
      readonly buttons?: number;
    }
  | {
      readonly kind: 'cancel';
      /** When omitted, cancels all currently active pointers. */
      readonly id?: number;
    }
  | {
      readonly kind: 'wheel';
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly ctrlKey?: boolean;
      readonly isMomentum?: boolean;
      readonly isDiscrete?: boolean;
    }
  | { readonly kind: 'wheel_end'; readonly x?: number; readonly y?: number }
  | {
      readonly kind: 'semantic';
      readonly action: 'tap' | 'nudge' | 'zoom' | 'rotate' | 'cancel';
      readonly deltaX?: number;
      readonly deltaY?: number;
      readonly scaleFactor?: number;
      readonly deltaRotationRad?: number;
    }
  | { readonly kind: 'blur' }
  | { readonly kind: 'visibility_hidden' }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'time_jump'; readonly deltaMs: number };

export interface CdpTouchPoint {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly force?: number;
}

export type CdpMouseButton = 'none' | 'left' | 'right' | 'middle';

export type CdpBatchStep =
  | { readonly type: 'wait'; readonly ms: number }
  | { readonly type: 'touchStart'; readonly points: readonly CdpTouchPoint[] }
  | { readonly type: 'touchMove'; points: readonly CdpTouchPoint[] }
  | { readonly type: 'touchEnd'; readonly points: readonly CdpTouchPoint[] }
  | { readonly type: 'touchCancel' }
  | {
      readonly type: 'mouseMove' | 'mouseDown' | 'mouseUp' | 'penMove' | 'penDown' | 'penUp';
      readonly x: number;
      readonly y: number;
      readonly button: CdpMouseButton;
      readonly buttons: number;
      readonly force?: number;
    }
  | {
      readonly type: 'mouseWheel';
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    };

export interface ElementBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function cdpButtonName(button?: number): CdpMouseButton {
  if (button === 2) return 'right';
  if (button === 1) return 'middle';
  if (button === -1) return 'none';
  return 'left';
}

function cdpDefaultButtons(btn: CdpMouseButton): number {
  if (btn === 'right') return 2;
  if (btn === 'middle') return 4;
  if (btn === 'none') return 0;
  return 1;
}

interface ActiveCdpPointer {
  id: number;
  x: number;
  y: number;
  button: CdpMouseButton;
  buttons: number;
}

export interface CompileCdpOptions {
  readonly clampToElement?: boolean;
  readonly autoRelease?: boolean;
  readonly settleMs?: number;
  /** Optional viewport offset added after element-local projection (e.g. iframe offset). */
  readonly viewportOffset?: { readonly x: number; readonly y: number };
  /** Coalesce consecutive distinct-finger moves into one multi-point touchMove (default true). */
  readonly coalesceTouchMoves?: boolean;
  /** Auto-release strategy for leftover touches: simultaneous drop (default) or staggered one-by-one lift. */
  readonly releaseStrategy?: 'simultaneous' | 'staggered';
}

/**
 * Pure zero-dependency compiler from element-local `TraceAction[]` into strictly valid
 * Chromium CDP `CdpBatchStep[]` (touch 1–5 fingers, stylus pen, mouse, and wheel/ctrl-pinch).
 */
export function compileToCdpSteps(
  rect: ElementBox,
  actions: readonly TraceAction[],
  opts?: CompileCdpOptions,
): CdpBatchStep[] {
  const clamp = opts?.clampToElement ?? true;
  const offX = opts?.viewportOffset?.x ?? 0;
  const offY = opts?.viewportOffset?.y ?? 0;
  const coalesceMoves = opts?.coalesceTouchMoves ?? true;
  const releaseStrategy = opts?.releaseStrategy ?? 'simultaneous';
  const toViewport = (x: number, y: number): { x: number; y: number } => {
    const padX = Math.min(4, rect.width * 0.5);
    const padY = Math.min(4, rect.height * 0.5);
    const lx = clamp ? Math.max(padX, Math.min(rect.width - padX, x)) : x;
    const ly = clamp ? Math.max(padY, Math.min(rect.height - padY, y)) : y;
    return {
      x: Math.round(rect.left + lx + offX),
      y: Math.round(rect.top + ly + offY),
    };
  };

  const steps: CdpBatchStep[] = [];
  const activeTouches = new Map<number, { id: number; x: number; y: number; force?: number }>();
  const touchSlotByActionId = new Map<number, number>();
  let activePen: ActiveCdpPointer | null = null;
  let activeMouse: ActiveCdpPointer | null = null;
  const coalescedTouchMoveIds = new Set<number>();

  const snapshotTouches = (): CdpTouchPoint[] => Array.from(activeTouches.values(), (p) => ({ ...p }));

  const allocateTouchSlot = (actionId: number): number => {
    const used = new Set(touchSlotByActionId.values());
    for (let slot = 0; slot < 5; slot++) {
      if (!used.has(slot)) {
        touchSlotByActionId.set(actionId, slot);
        return slot;
      }
    }
    throw new Error('Unexpected overflow past 5 active touch slots');
  };

  const isIdInUse = (id: number): boolean =>
    activeTouches.has(id) || activePen?.id === id || activeMouse?.id === id;

  for (const action of actions) {
    if (action.kind !== 'move') coalescedTouchMoveIds.clear();

    switch (action.kind) {
      case 'wait':
        if (action.ms > 0) steps.push({ type: 'wait', ms: Math.round(action.ms) });
        break;
      case 'down': {
        if (isIdInUse(action.id)) break;
        const pt = toViewport(action.x, action.y);
        const btn = cdpButtonName(action.button);
        if (action.pointerType === 'touch') {
          if (activeTouches.size >= 5) break;
          const slot = allocateTouchSlot(action.id);
          activeTouches.set(action.id, {
            id: slot,
            x: pt.x,
            y: pt.y,
            ...(action.pressure !== undefined ? { force: action.pressure } : {}),
          });
          steps.push({ type: 'touchStart', points: snapshotTouches() });
        } else if (action.pointerType === 'pen') {
          if (activePen) break;
          const buttons = action.buttons ?? cdpDefaultButtons(btn);
          activePen = { id: action.id, x: pt.x, y: pt.y, button: btn, buttons };
          steps.push({ type: 'penMove', x: pt.x, y: pt.y, button: 'none', buttons: 0, force: 0 });
          steps.push({
            type: 'penDown',
            x: pt.x,
            y: pt.y,
            button: btn,
            buttons,
            force: action.pressure ?? 0.5,
          });
        } else {
          if (activeMouse) break;
          const buttons = action.buttons ?? cdpDefaultButtons(btn);
          activeMouse = { id: action.id, x: pt.x, y: pt.y, button: btn, buttons };
          steps.push({ type: 'mouseMove', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
          steps.push({ type: 'mouseDown', x: pt.x, y: pt.y, button: btn, buttons });
        }
        break;
      }
      case 'move': {
        const pt = toViewport(action.x, action.y);
        const existingTouch = activeTouches.get(action.id);
        if (existingTouch) {
          existingTouch.x = pt.x;
          existingTouch.y = pt.y;
          if (action.pressure !== undefined) existingTouch.force = action.pressure;
          const prevStep = steps[steps.length - 1];
          if (coalesceMoves && prevStep?.type === 'touchMove' && !coalescedTouchMoveIds.has(action.id)) {
            prevStep.points = snapshotTouches();
            coalescedTouchMoveIds.add(action.id);
          } else {
            coalescedTouchMoveIds.clear();
            coalescedTouchMoveIds.add(action.id);
            steps.push({ type: 'touchMove', points: snapshotTouches() });
          }
        } else if (activePen && activePen.id === action.id) {
          coalescedTouchMoveIds.clear();
          const buttons = action.buttons ?? activePen.buttons;
          activePen.x = pt.x;
          activePen.y = pt.y;
          activePen.buttons = buttons;
          steps.push({
            type: 'penMove',
            x: pt.x,
            y: pt.y,
            button: 'none',
            buttons,
            force: action.pressure ?? (buttons & 1 ? 0.5 : 0),
          });
        } else if (activeMouse && activeMouse.id === action.id) {
          coalescedTouchMoveIds.clear();
          const buttons = action.buttons ?? activeMouse.buttons;
          activeMouse.x = pt.x;
          activeMouse.y = pt.y;
          activeMouse.buttons = buttons;
          steps.push({ type: 'mouseMove', x: pt.x, y: pt.y, button: 'none', buttons });
        }
        break;
      }
      case 'up': {
        const liftedTouch = activeTouches.get(action.id);
        if (liftedTouch) {
          if (action.x !== undefined && action.y !== undefined) {
            const pt = toViewport(action.x, action.y);
            if (pt.x !== liftedTouch.x || pt.y !== liftedTouch.y) {
              liftedTouch.x = pt.x;
              liftedTouch.y = pt.y;
              coalescedTouchMoveIds.clear();
              steps.push({ type: 'touchMove', points: snapshotTouches() });
            }
          }
          activeTouches.delete(action.id);
          touchSlotByActionId.delete(action.id);
          // Chromium CDP touchEnd takes the released touch point(s), or [] when releasing the final active touch
          steps.push({ type: 'touchEnd', points: activeTouches.size > 0 ? [{ ...liftedTouch }] : [] });
        } else if (activePen && activePen.id === action.id) {
          const pt =
            action.x !== undefined && action.y !== undefined
              ? toViewport(action.x, action.y)
              : { x: activePen.x, y: activePen.y };
          const btn = action.button !== undefined ? cdpButtonName(action.button) : activePen.button;
          activePen = null;
          steps.push({ type: 'penUp', x: pt.x, y: pt.y, button: btn, buttons: action.buttons ?? 0 });
        } else if (activeMouse && activeMouse.id === action.id) {
          const pt =
            action.x !== undefined && action.y !== undefined
              ? toViewport(action.x, action.y)
              : { x: activeMouse.x, y: activeMouse.y };
          const btn = action.button !== undefined ? cdpButtonName(action.button) : activeMouse.button;
          activeMouse = null;
          steps.push({ type: 'mouseUp', x: pt.x, y: pt.y, button: btn, buttons: action.buttons ?? 0 });
        }
        break;
      }
      case 'cancel': {
        const hasId = action.id !== undefined;
        if (activeTouches.size > 0 && (!hasId || activeTouches.has(action.id))) {
          activeTouches.clear();
          touchSlotByActionId.clear();
          steps.push({ type: 'touchCancel' });
        }
        if (activePen && (!hasId || activePen.id === action.id)) {
          steps.push({ type: 'penUp', x: activePen.x, y: activePen.y, button: activePen.button, buttons: 0 });
          activePen = null;
        }
        if (activeMouse && (!hasId || activeMouse.id === action.id)) {
          steps.push({ type: 'mouseUp', x: activeMouse.x, y: activeMouse.y, button: activeMouse.button, buttons: 0 });
          activeMouse = null;
        }
        break;
      }
      case 'wheel': {
        const pt = toViewport(action.x, action.y);
        steps.push({
          type: 'mouseWheel',
          x: pt.x,
          y: pt.y,
          deltaX: action.deltaX,
          deltaY: action.deltaY,
          // CDP modifiers bitmask: 2 = Ctrl
          modifiers: action.ctrlKey ? 2 : 0,
        });
        break;
      }
      case 'wheel_end':
      case 'semantic':
      case 'blur':
      case 'visibility_hidden':
      case 'time_jump':
        break;
    }
  }

  if (opts?.autoRelease ?? true) {
    if (activeTouches.size > 0) {
      steps.push({ type: 'wait', ms: 10 });
      if (releaseStrategy === 'staggered' && activeTouches.size > 1) {
        for (const [id, pt] of [...activeTouches.entries()]) {
          activeTouches.delete(id);
          touchSlotByActionId.delete(id);
          steps.push({ type: 'touchEnd', points: activeTouches.size > 0 ? [{ ...pt }] : [] });
          if (activeTouches.size > 0) steps.push({ type: 'wait', ms: 12 });
        }
      } else {
        activeTouches.clear();
        touchSlotByActionId.clear();
        steps.push({ type: 'touchEnd', points: [] });
      }
    }
    if (activePen) {
      steps.push({ type: 'penUp', x: activePen.x, y: activePen.y, button: activePen.button, buttons: 0 });
      activePen = null;
    }
    if (activeMouse) {
      steps.push({ type: 'mouseUp', x: activeMouse.x, y: activeMouse.y, button: activeMouse.button, buttons: 0 });
      activeMouse = null;
    }
  }

  if (opts?.settleMs && opts.settleMs > 0) {
    steps.push({ type: 'wait', ms: opts.settleMs });
  }

  return steps;
}
