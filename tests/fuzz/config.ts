import type { Parameters as FcParameters } from 'fast-check';

function parseEnvInt(name: string): number | null {
  const raw = process.env[name];
  if (!raw || raw.trim() === '') return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Resolve effective fast-check run count from `FUZZ_RUNS` or `FUZZ_CDP_RUNS` env overrides. */
export function resolveFuzzRuns(defaultRuns: number, cdp = false): number {
  const override = parseEnvInt(cdp ? 'FUZZ_CDP_RUNS' : 'FUZZ_RUNS');
  return override !== null && override > 0 ? override : defaultRuns;
}

/** Resolve fast-check execution parameters with optional `FUZZ_SEED` replay support. */
export function fuzzOptions<T = unknown>(
  defaultRuns: number,
  opts?: { readonly cdp?: boolean; readonly seedOffset?: number; readonly maxSkipsPerRun?: number },
): FcParameters<T> {
  const numRuns = resolveFuzzRuns(defaultRuns, opts?.cdp);
  const seed = parseEnvInt('FUZZ_SEED');
  const params: FcParameters<T> = { numRuns };
  if (seed !== null) {
    params.seed = seed + (opts?.seedOffset ?? 0);
  }
  if (opts?.maxSkipsPerRun !== undefined) {
    params.maxSkipsPerRun = opts.maxSkipsPerRun;
  }
  return params;
}
