// QA review of chore/web-eslint (6d634f5): ESLint 10 flat config for dev/web, `npm run lint`,
// run in pr.yml `web-unit`. Runs dev/web's own ESLint CLI with the arguments of its `lint` script
// (what CI runs), on code fed through stdin under a virtual file name, so nothing is written
// under dev/. Needs `npm ci` in dev/web; without it (pr.yml's backend job, which runs these unit
// tests, installs only dev/backend and qa) every test here is reported as skipped.
//
// QA-LINT-1: `eslint .` exits 0 when there are only warnings, and react-hooks 7's recommended
// preset reports `exhaustive-deps` (a missing or wrong hook dependency, the stale-closure bug
// class) as a warning. So CI's lint step passes a PR that adds one: "0 problems" is not enforced.
//
// The other tests pin the rest of the acceptance criteria (undefined/unused vars, rules of hooks
// in .js and .jsx, Vitest globals only in test files, build/ ignored); they pass at 6d634f5.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Each ESLint run starts a Node process (1-5 s on a loaded machine).
jest.setTimeout(60000);

const WEB = path.resolve(__dirname, '../../../dev/web');
const ESLINT_BIN = path.join(WEB, 'node_modules/eslint/bin/eslint.js');

/** The arguments of dev/web's `npm run lint` after `eslint`. */
function lintScriptArgs() {
  const script = JSON.parse(fs.readFileSync(path.join(WEB, 'package.json'), 'utf8')).scripts.lint;
  const [bin, ...args] = script.trim().split(/\s+/);
  if (bin !== 'eslint') throw new Error(`dev/web lint script does not start with eslint: ${script}`);
  return args;
}

/**
 * Lints `code` as if it were dev/web/<file>, with the lint script's arguments.
 * @returns {{ status: number, messages: { ruleId: string|null, severity: number }[] }}
 */
function lint(code, file) {
  const run = spawnSync(
    process.execPath,
    [ESLINT_BIN, ...lintScriptArgs(), '--format', 'json', '--stdin', '--stdin-filename', file],
    { cwd: WEB, input: code, encoding: 'utf8', timeout: 60000 }
  );
  if (run.error) throw run.error;
  let results;
  try {
    results = JSON.parse(run.stdout);
  } catch {
    throw new Error(`eslint printed no JSON (exit ${run.status}): ${run.stderr || run.stdout}`);
  }
  return { status: run.status, messages: results.flatMap((r) => r.messages) };
}

const rules = ({ messages }) => messages.map((m) => m.ruleId);

const MISSING_DEPENDENCY = [
  "import { useEffect } from 'react';",
  'export default function Probe({ value }) {',
  '  useEffect(() => { console.log(value); }, []);',
  '  return <p />;',
  '}',
].join('\n');

const describeWithWebEslint = fs.existsSync(ESLINT_BIN) ? describe : describe.skip;

describeWithWebEslint('QA-LINT-1: the lint step CI runs fails on a react-hooks/exhaustive-deps violation', () => {
  it('reports the missing dependency', () => {
    expect(rules(lint(MISSING_DEPENDENCY, 'src/qaLintProbe.jsx'))).toContain('react-hooks/exhaustive-deps');
  });

  it('exits non-zero, so pr.yml web-unit fails', () => {
    const result = lint(MISSING_DEPENDENCY, 'src/qaLintProbe.jsx');
    expect(result.status).not.toBe(0);
  });
});

describeWithWebEslint('dev/web lint config catches what it is meant to (AC 2)', () => {
  it.each(['src/qaLintProbe.jsx', 'src/services/qaLintProbe.js'])('undefined and unused variables in %s', (file) => {
    const result = lint('const unused = 1;\nexport default function f() { return notDefined; }\n', file);
    expect(result.status).toBe(1);
    expect(rules(result)).toEqual(expect.arrayContaining(['no-undef', 'no-unused-vars']));
  });

  it('an undefined JSX component, and a component used only in JSX is not "unused"', () => {
    const code = "import DevItem from './components/DevItem';\nexport default function P() { return <div><DevItem /><Missing /></div>; }\n";
    const result = lint(code, 'src/qaLintProbe.jsx');
    expect(result.messages.map((m) => `${m.ruleId}: ${m.message}`)).toEqual(["no-undef: 'Missing' is not defined."]);
  });

  it.each(['src/qaLintProbe.jsx', 'src/services/qaLintProbe.js'])('a conditional hook call in %s (rules-of-hooks)', (file) => {
    const code = "import { useState } from 'react';\nexport function useProbe(on) { if (on) { useState(0); } return on; }\n";
    expect(rules(lint(code, file))).toContain('react-hooks/rules-of-hooks');
  });

  it('Vitest and Node globals are undefined outside test files', () => {
    const code = 'export const a = [describe, it, expect, vi, process];\n';
    expect(rules(lint(code, 'src/services/qaLintProbe.js'))).toEqual(Array(5).fill('no-undef'));
  });

  it('Vitest globals are defined in test files and src/setupTests.js', () => {
    const code = "describe('x', () => { it('y', () => { expect(vi.fn()).toBeDefined(); }); });\n";
    expect(lint(code, 'src/services/qaLintProbe.test.js').messages).toEqual([]);
    expect(lint(code, 'src/components/qaLintProbe.test.jsx').messages).toEqual([]);
    expect(lint(code, 'src/setupTests.js').messages).toEqual([]);
  });

  it('build/ (vite build output) is not linted', () => {
    const result = lint('var x = notDefined;\n', 'build/assets/index-qa.js');
    expect(rules(result)).not.toContain('no-undef');
  });
});
