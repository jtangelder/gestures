import type { ElementBox } from '../harness/trace-ir.js';

export type IosStageKind = 'box' | 'scroll-y' | 'scroll-x' | 'page-scroll';
export type IosDomVariant = 'default' | 'shadow-open' | 'shadow-closed' | 'svg' | 'transformed' | 'nested';

export interface IosStageConfig {
  readonly label: string;
  readonly stageKind: IosStageKind;
  readonly domVariant?: IosDomVariant;
  readonly preset: 'full' | 'tap' | 'hold' | 'pan' | 'swipe' | 'pinch' | 'rotate' | 'quickScale';
  readonly opts?: Record<string, unknown>;
  readonly allowPinchZoom?: boolean;
}

export interface IosEnvInfo {
  readonly userAgent: string;
  readonly maxTouchPoints: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly devicePixelRatio: number;
  readonly supportsPanYPinchZoom: boolean;
}

export interface IosCalibrationHit {
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerType: string;
  readonly isTrusted: boolean;
}

export interface IosCapturedEvent {
  readonly kind: string;
  readonly state: string;
  readonly isTrusted: boolean;
  readonly payload: Record<string, unknown>;
}

export interface IosStageSetupResult {
  readonly rect: ElementBox;
  readonly touchAction: string;
  readonly scrollTop: number;
  readonly scrollLeft: number;
}

export interface IosCollectResult {
  readonly events: readonly IosCapturedEvent[];
  readonly childEvents?: readonly string[];
  readonly violations: readonly string[];
  readonly isActive: boolean;
  readonly touchAction: string;
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly viewportScale: number;
}

export interface RpcRequestMap {
  ping: Record<string, never>;
  startCalibration: { readonly label?: string };
  readCalibration: { readonly timeoutMs?: number };
  setupStage: IosStageConfig;
  clearEvents: Record<string, never>;
  resetScroll: { readonly scrollTop?: number; readonly scrollLeft?: number };
  waitScrollIdle: { readonly timeoutMs?: number };
  collect: { readonly waitQuiescentMs?: number };
  disposeStage: Record<string, never>;
  reloadPage: Record<string, never>;
}

export interface RpcResponseMap {
  ping: IosEnvInfo;
  startCalibration: { readonly ok: true };
  readCalibration: IosCalibrationHit;
  setupStage: IosStageSetupResult;
  clearEvents: { readonly ok: true };
  resetScroll: { readonly scrollTop: number; readonly scrollLeft: number; readonly rect: ElementBox };
  waitScrollIdle: { readonly scrollTop: number; readonly scrollLeft: number };
  collect: IosCollectResult;
  disposeStage: { readonly touchAction: string };
  reloadPage: { readonly ok: true };
}

export type RpcOp = keyof RpcRequestMap;

export interface RpcEnvelope<K extends RpcOp = RpcOp> {
  readonly id: number;
  readonly op: K;
  readonly params: RpcRequestMap[K];
}
