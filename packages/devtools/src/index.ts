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
  DomTraceRecorder,
  type DomTraceEntry,
  type DomTraceRecorderOptions,
  type DomTraceRecordOptions,
} from './dom-recorder.js';
