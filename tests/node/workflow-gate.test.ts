import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

function extractChangeGateScript(workflowFile: string): string {
  const fullPath = path.join(rootDir, '.github', 'workflows', workflowFile);
  const content = readFileSync(fullPath, 'utf8');
  const match = content.match(/run: \|\n([\s\S]+?)\n\n {2}(?:ios-safari|deep-fuzz):/);
  if (!match?.[1]) {
    throw new Error(`Could not locate check-changes run script in ${workflowFile}`);
  }
  return match[1].replace(/^ {10}/gm, '');
}

interface MockGhSpec {
  readonly runsResponse?: unknown;
  readonly runsExitCode?: number;
  readonly compareResponse?: unknown;
  readonly compareExitCode?: number;
}

function runGate(
  script: string,
  workflowFile: string,
  eventName: string,
  headSha: string,
  mock: MockGhSpec = {},
): { shouldRun: string; stdout: string } {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gestures-wf-gate-'));
  try {
    const ghPath = path.join(tmpDir, 'gh');
    const outPath = path.join(tmpDir, 'github_output');
    const runsJsonPath = path.join(tmpDir, 'runs.json');
    const compareJsonPath = path.join(tmpDir, 'compare.json');
    writeFileSync(outPath, '');
    writeFileSync(runsJsonPath, JSON.stringify(mock.runsResponse ?? { workflow_runs: [] }));
    writeFileSync(compareJsonPath, JSON.stringify(mock.compareResponse ?? { status: 'ahead', files: [] }));
    const runsExit = mock.runsExitCode ?? 0;
    const compareExit = mock.compareExitCode ?? 0;

    writeFileSync(
      ghPath,
      `#!/bin/sh
case "$*" in
  *"/runs?"*)
    if [ "${runsExit}" -ne 0 ]; then exit ${runsExit}; fi
    cat "${runsJsonPath}"
    exit 0
    ;;
  *"/compare/"*)
    if [ "${compareExit}" -ne 0 ]; then exit ${compareExit}; fi
    cat "${compareJsonPath}"
    exit 0
    ;;
  *)
    printf 'Unexpected gh args: %s\\n' "$*" >&2
    exit 1
    ;;
esac
`,
    );
    chmodSync(ghPath, 0o755);

    const stdout = execFileSync('bash', ['--norc', '--noprofile', '-euo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PS1: '',
        PATH: `${tmpDir}:${process.env['PATH'] ?? ''}`,
        GH_TOKEN: 'test-token',
        EVENT_NAME: eventName,
        REPO: 'jtangelder/gestures',
        BRANCH: 'greenfield-v1',
        HEAD_SHA: headSha,
        WORKFLOW_FILE: workflowFile,
        GITHUB_OUTPUT: outPath,
      },
    }).trim();

    const output = readFileSync(outPath, 'utf8').trim();
    const match = output.match(/^should_run=(true|false)$/m);
    if (!match?.[1]) throw new Error(`Missing should_run output in "${output}"`);
    return { shouldRun: match[1], stdout };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('Nightly CI workflow check-changes gate (fuzz.yml) & ios.yml triggers', () => {
  it('ios.yml: runs on pull_request and workflow_dispatch without a nightly schedule trigger', () => {
    const iosYml = readFileSync(path.join(rootDir, '.github', 'workflows', 'ios.yml'), 'utf8');
    expect(iosYml).toMatch(/^\s{2}pull_request:/m);
    expect(iosYml).toMatch(/^\s{2}workflow_dispatch:/m);
    expect(iosYml).not.toMatch(/^\s{2}schedule:/m);
  });

  const wf = 'fuzz.yml';
  const siblingWf = 'ios.yml';
  const script = extractChangeGateScript(wf);

  it(`${wf}: gates schedule runs accurately and fails open on diverged, truncated, or failing API calls`, () => {
    // Non-schedule events always run
    expect(runGate(script, wf, 'workflow_dispatch', 'aaaa111').shouldRun).toBe('true');
    expect(runGate(script, wf, 'pull_request', 'aaaa111').shouldRun).toBe('true');

    // First run with no prior green run triggers
    expect(runGate(script, wf, 'schedule', 'aaaa111', { runsResponse: { workflow_runs: [] } }).shouldRun).toBe('true');

    // Identical HEAD SHA skips
    expect(
      runGate(script, wf, 'schedule', 'aaaa111', {
        runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
      }).shouldRun,
    ).toBe('false');

    // Docs-only & sibling-workflow-only changes skip
    expect(
      runGate(script, wf, 'schedule', 'bbbb222', {
        runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
        compareResponse: {
          status: 'ahead',
          files: [
            { filename: 'README.md' },
            { filename: 'docs/GLOSSARY.md' },
            { filename: `.github/workflows/${siblingWf}` },
          ],
        },
      }).shouldRun,
    ).toBe('false');

    // Relevant package/test/config/workflow edits trigger
    for (const changedFile of [
      'packages/core/src/session.ts',
      'tests/fuzz/oracle.ts',
      'tests/harness/trace-ir.ts',
      'package.json',
      'pnpm-lock.yaml',
      `.github/workflows/${wf}`,
    ]) {
      expect(
        runGate(script, wf, 'schedule', 'cccc333', {
          runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
          compareResponse: { status: 'ahead', files: [{ filename: changedFile }] },
        }).shouldRun,
      ).toBe('true');
    }

    // Diverged history (force-push/rebase) fails open
    expect(
      runGate(script, wf, 'schedule', 'dddd444', {
        runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
        compareResponse: { status: 'diverged', files: [{ filename: 'README.md' }] },
      }).shouldRun,
    ).toBe('true');

    // Truncated compare list (>= 300 files) fails open
    expect(
      runGate(script, wf, 'schedule', 'eeee555', {
        runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
        compareResponse: {
          status: 'ahead',
          files: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/page-${i}.md` })),
        },
      }).shouldRun,
    ).toBe('true');

    // GitHub API failures fail open
    expect(runGate(script, wf, 'schedule', 'ffff666', { runsExitCode: 1 }).shouldRun).toBe('true');
    expect(
      runGate(script, wf, 'schedule', 'ffff666', {
        runsResponse: { workflow_runs: [{ head_sha: 'aaaa111' }] },
        compareExitCode: 1,
      }).shouldRun,
    ).toBe('true');
  });
});
