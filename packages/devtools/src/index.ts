export {
  parseTrace,
  replayTrace,
  serializeTrace,
  TRACE_SCHEMA_VERSION,
  TraceParseError,
  type ParseTraceOptions,
  type ReplayClock,
  type ReplayTarget,
  type ReplayTraceOptions,
  type TraceRecord,
} from './trace-log.js';
export {
  analyzeAnomalies,
  parseDomTrace,
  type AnalyzeAnomaliesOptions,
  type AnomalyCode,
  type DomTraceEntry,
  type ParsedDomTrace,
  type TraceAnomaly,
} from './analysis.js';
export {
  DomTraceRecorder,
  type DomTraceRecorderOptions,
  type DomTraceRecordOptions,
} from './dom-recorder.js';
export {
  auditSurface,
  type SurfaceWarning,
  type SurfaceWarningCode,
  type SurfaceWarningSeverity,
} from './warnings.js';
