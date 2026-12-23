#!/usr/bin/env node
/**
 * Writes one CI job's test results as a GitHub Actions job summary (spec 13, AC-11/AC-12).
 *
 *   node qa/scripts/ci-summary.js --title "<job name>" --artifact <artifact name> \
 *     [--retention-days N] [--evidence <dir>] \
 *     [--artifact-url <url>] [--upload-outcome <outcome>] \
 *     --report <kind> <path> "<label>" [--report ...] [--step "<label>" <outcome> ...]
 *
 * --artifact-url / --upload-outcome take the upload step's `artifact-url` output and `outcome`
 * (passed through `env:`), --step any other step's `outcome` (success, failure, cancelled,
 * skipped; empty means it did not run). All three may be empty strings.
 *
 * <kind> is the format of the file at <path>:
 *   cucumber    Cucumber JSON (`--format json:<path>`)
 *   playwright  Playwright JSON reporter
 *   jest        Jest `--json --outputFile=<path>`
 *   junit       JUnit XML (Vitest's built-in `junit` reporter)
 *
 * The Markdown is appended to $GITHUB_STEP_SUMMARY, or printed when that is unset (local runs).
 * Per report: passed/failed/skipped counts and the duration when the file has one; then up to
 * MAX_FAILURES failing test names for the whole job, and a "+N more" line for the rest. A missing
 * or unreadable file is "no report produced" (the runner crashed or never started), never an
 * error. --evidence counts the screenshots and traces kept in a Playwright output dir.
 * The "Tests:" verdict is "all passed" only if every report was read, no test failed, nothing
 * failed outside a counted test (a Jest file that did not run, a Playwright global error), no
 * --step failed or was cancelled, and some test ran; see verdict().
 *
 * Dependency-free on purpose: it runs in jobs that may have failed before `npm ci`, and it never
 * fails the job (exit code 0, whatever happens). Test names are the only test content it prints:
 * no error messages, step text or attachments, which could carry request data.
 */
const fs = require('fs');
const path = require('path');

const MAX_FAILURES = 20;
const MAX_NAME_LENGTH = 300;
const KINDS = ['cucumber', 'playwright', 'jest', 'junit'];

// Absolute paths in reports are shortened to the path inside this directory ($GITHUB_WORKSPACE).
let workspaceDir = null;

// ---------------------------------------------------------------- parsers
// Each returns { passed, failed, skipped, flaky?, durationMs?, failures: [name], notes: [text] }.

const CUCUMBER_FAILED = new Set(['failed', 'ambiguous', 'undefined', 'pending']);

function parseCucumber(text) {
  const features = JSON.parse(text);
  if (!Array.isArray(features)) throw new Error('not a Cucumber JSON array');
  const result = emptyResult();
  let durationNs = 0;
  for (const feature of features) {
    for (const element of (feature && feature.elements) || []) {
      if (element.type && element.type !== 'scenario') continue;
      const results = [...(element.before || []), ...(element.steps || []), ...(element.after || [])]
        .map((step) => step && step.result)
        .filter(Boolean);
      for (const r of results) if (typeof r.duration === 'number') durationNs += r.duration;
      const statuses = results.map((r) => r.status);
      if (statuses.some((s) => CUCUMBER_FAILED.has(s))) {
        result.failed += 1;
        result.failures.push(joinName([feature.name, element.name]) + lineSuffix(feature.uri, element.line));
      } else if (statuses.length === 0 || statuses.some((s) => s === 'skipped')) {
        result.skipped += 1;
      } else {
        result.passed += 1;
      }
    }
  }
  // Cucumber JSON durations are nanoseconds.
  if (durationNs > 0) result.durationMs = durationNs / 1e6;
  return result;
}

function parsePlaywright(text) {
  const report = JSON.parse(text);
  if (!report || typeof report !== 'object' || !report.stats) throw new Error('not a Playwright JSON report');
  const { stats } = report;
  const result = emptyResult();
  result.passed = stats.expected || 0;
  result.failed = stats.unexpected || 0;
  result.skipped = stats.skipped || 0;
  result.flaky = stats.flaky || 0;
  if (typeof stats.duration === 'number') result.durationMs = stats.duration;
  const walk = (suite, titles) => {
    // A file's own suite is titled with its path, which the "(file:line)" suffix already shows.
    const here = suite.title && suite.title !== suite.file ? [...titles, suite.title] : titles;
    for (const spec of suite.specs || []) {
      const failedTest = (spec.tests || []).some((t) => t.status === 'unexpected');
      if (failedTest) result.failures.push(joinName([...here, spec.title]) + lineSuffix(spec.file, spec.line));
    }
    for (const child of suite.suites || []) walk(child, here);
  };
  for (const suite of report.suites || []) walk(suite, []);
  // Errors outside any test (global setup, web server start, a broken config) have no test name.
  const globalErrors = (report.errors || []).length;
  if (globalErrors > 0) {
    result.errors += globalErrors;
    result.notes.push(`${globalErrors} error(s) outside any test (global setup or web server); see the HTML report or the job log`);
  }
  return result;
}

function parseJest(text) {
  const report = JSON.parse(text);
  if (!report || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    throw new Error('not a Jest JSON report');
  }
  const result = emptyResult();
  result.passed = report.numPassedTests || 0;
  result.failed = report.numFailedTests || 0;
  result.skipped = (report.numPendingTests || 0) + (report.numTodoTests || 0);
  let end = 0;
  for (const file of report.testResults) {
    if (typeof file.endTime === 'number') end = Math.max(end, file.endTime);
    const assertions = file.assertionResults || [];
    for (const a of assertions) {
      if (a.status === 'failed') result.failures.push(a.fullName || joinName([...(a.ancestorTitles || []), a.title]));
    }
    // A test file that failed to run at all (syntax error, import error) has no failed test.
    if (file.status === 'failed' && !assertions.some((a) => a.status === 'failed')) {
      result.errors += 1;
      result.failures.push(`${relativeName(file.name)} (test file failed to run)`);
      result.notes.push(`${relativeName(file.name)} failed to run; its tests are not counted`);
    }
  }
  // Jest can fail a run with every test passed (open handles with --detectOpenHandles, a
  // coverage threshold, a global setup error).
  if (report.success === false && result.failed === 0 && result.errors === 0) {
    result.errors += 1;
    result.notes.push('Jest reported the run as failed although no test failed; see the job log');
  }
  if (typeof report.startTime === 'number' && end > report.startTime) result.durationMs = end - report.startTime;
  return result;
}

function parseJunit(text) {
  if (!/<testsuites?\b/.test(text)) throw new Error('not a JUnit XML report');
  const result = emptyResult();
  const testcase = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match;
  while ((match = testcase.exec(text)) !== null) {
    const attrs = parseAttributes(match[1]);
    const body = match[2] || '';
    // Vitest: classname is the test file, name the describe/test titles joined with " > ".
    const name = attrs.classname && attrs.name ? `${attrs.name.trim()} (${attrs.classname.trim()})` : joinName([attrs.classname, attrs.name]);
    if (/<(failure|error)\b/.test(body)) {
      result.failed += 1;
      result.failures.push(name);
    } else if (/<skipped\b/.test(body)) {
      result.skipped += 1;
    } else {
      result.passed += 1;
    }
  }
  const root = /<testsuites\b([^>]*)>/.exec(text);
  const time = root && Number(parseAttributes(root[1]).time);
  if (time > 0) {
    result.durationMs = time * 1000;
  } else {
    let sum = 0;
    const suite = /<testsuite\b([^>]*)>/g;
    while ((match = suite.exec(text)) !== null) sum += Number(parseAttributes(match[1]).time) || 0;
    if (sum > 0) result.durationMs = sum * 1000;
  }
  return result;
}

const PARSERS = { cucumber: parseCucumber, playwright: parsePlaywright, jest: parseJest, junit: parseJunit };

// ---------------------------------------------------------------- helpers

function emptyResult() {
  // errors: failures outside any counted test (a test file that did not run, a global setup).
  return { passed: 0, failed: 0, skipped: 0, errors: 0, failures: [], notes: [] };
}

function parseAttributes(source) {
  const attrs = {};
  const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attr.exec(source)) !== null) attrs[match[1]] = decodeXml(match[2] !== undefined ? match[2] : match[3]);
  return attrs;
}

function decodeXml(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (whole, entity) => {
    const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity.toLowerCase()];
    if (named) return named;
    const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function joinName(parts) {
  return parts.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()).join(' › ') || '(unnamed test)';
}

function lineSuffix(file, line) {
  if (!file) return '';
  return ` (${relativeName(file)}${typeof line === 'number' ? `:${line}` : ''})`;
}

// Absolute paths in reports name the runner's checkout; the path inside the repo is enough.
function relativeName(file) {
  if (typeof file !== 'string') return '(unknown file)';
  const workspace = workspaceDir || process.cwd();
  const relative = path.isAbsolute(file) ? path.relative(workspace, file) : file;
  return relative.startsWith('..') ? path.basename(file) : relative;
}

// One line of Markdown that renders as plain text: no links, emphasis, tables or HTML.
function escapeMarkdown(text) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  const short = oneLine.length > MAX_NAME_LENGTH ? `${oneLine.slice(0, MAX_NAME_LENGTH - 1)}…` : oneLine;
  return short
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]#!|~])/g, '\\$1')
    .replace(/^([-+=]|\d+[.)])/, '\\$1');
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function readReport({ kind, file, label }) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { label, file, missing: `no report produced (${file} not found)` };
  }
  try {
    return { label, file, ...PARSERS[kind](text) };
  } catch (error) {
    // Never the parser's message: JSON.parse quotes the file's text, which may be anything.
    return { label, file, missing: `no report produced (${file} is not a readable ${kind} report)` };
  }
}

function countEvidence(dir) {
  const counts = { screenshots: 0, traces: 0, videos: 0, bytes: 0 };
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (/\.png$/i.test(entry.name)) counts.screenshots += 1;
        else if (/^trace.*\.zip$/i.test(entry.name)) counts.traces += 1;
        else if (/\.webm$/i.test(entry.name)) counts.videos += 1;
        try {
          counts.bytes += fs.statSync(full).size;
        } catch (error) {
          // gone between readdir and stat: not counted
        }
      }
    }
  };
  walk(dir);
  return counts;
}

// ---------------------------------------------------------------- Markdown

// "all passed" only when every report was read, no test failed, nothing failed outside a counted
// test (Jest files that did not run, Playwright global errors), no --step failed or was cancelled,
// and at least one test ran (QA-CI13-2).
function verdict({ reports, steps, failedTotal, missing }) {
  const read = reports.filter((r) => !r.missing);
  const errors = read.reduce((n, r) => n + (r.errors || 0), 0);
  const ran = read.reduce((n, r) => n + r.passed + r.failed + (r.flaky || 0), 0);
  const failedSteps = steps.filter((s) => s.outcome === 'failure').length;
  const cancelledSteps = steps.filter((s) => s.outcome === 'cancelled').length;
  const extras = [];
  if (errors > 0) extras.push(`${errors} error(s) outside the counted tests`);
  if (failedSteps > 0) extras.push(`${failedSteps} step(s) failed`);
  if (cancelledSteps > 0) extras.push(`${cancelledSteps} step(s) cancelled`);
  if (missing > 0) extras.push(`${missing} report(s) not produced`);
  const detail = extras.length > 0 ? ` (${extras.join(', ')})` : '';
  if (failedTotal > 0) return `**${failedTotal} failed**${detail}`;
  if (errors > 0 || failedSteps > 0) return `**failed**${detail}; see the notes, the steps and the job log`;
  if (missing > 0 || cancelledSteps > 0) return `**incomplete**${detail}`;
  if (reports.length > 0 && ran === 0) return '**no tests ran**';
  return '**all passed**';
}

function render({ title, artifact, retentionDays, reports, evidence, runUrl, steps, artifactUrl, uploadOutcome }) {
  const lines = [`## ${escapeMarkdown(title)}`, ''];
  const failedTotal = reports.reduce((n, r) => n + (r.missing ? 0 : r.failed), 0);
  const missing = reports.filter((r) => r.missing).length;
  lines.push(`Tests: ${verdict({ reports, steps, failedTotal, missing })}`, '');

  // Steps that are no test report (a build, a lint) or whose outcome explains a missing report.
  if (steps.length > 0) {
    lines.push('| Step | Outcome |', '| --- | --- |');
    for (const s of steps) lines.push(`| ${escapeMarkdown(s.label)} | ${escapeMarkdown(s.outcome || 'did not run')} |`);
    lines.push('');
  }

  lines.push('| Report | Passed | Failed | Skipped | Duration |', '| --- | ---: | ---: | ---: | ---: |');
  for (const r of reports) {
    if (r.missing) {
      lines.push(`| ${escapeMarkdown(r.label)} | – | – | – | ${escapeMarkdown(r.missing)} |`);
    } else {
      const skipped = r.flaky ? `${r.skipped} (+${r.flaky} flaky, passed on retry)` : `${r.skipped}`;
      lines.push(`| ${escapeMarkdown(r.label)} | ${r.passed} | ${r.failed} | ${skipped} | ${formatDuration(r.durationMs)} |`);
    }
  }
  lines.push('');

  const notes = reports.flatMap((r) => (r.missing ? [] : r.notes.map((n) => `${r.label}: ${n}`)));
  for (const note of notes) lines.push(`> ${escapeMarkdown(note)}`, '');

  let budget = MAX_FAILURES;
  for (const r of reports) {
    if (r.missing || r.failures.length === 0) continue;
    lines.push(`**Failing tests: ${escapeMarkdown(r.label)}**`, '');
    const shown = r.failures.slice(0, budget);
    for (const name of shown) lines.push(`- ${escapeMarkdown(name)}`);
    budget -= shown.length;
    const more = r.failures.length - shown.length;
    if (more > 0) lines.push(`- +${more} more (see the report in the artifact)`);
    lines.push('');
  }

  if (evidence) {
    const { screenshots, traces, videos, bytes } = evidence;
    if (screenshots + traces + videos === 0) {
      lines.push('Failure evidence: none (no screenshot or trace was kept).', '');
    } else {
      const parts = [`${screenshots} screenshot(s)`, `${traces} trace(s)`];
      if (videos) parts.push(`${videos} video(s)`);
      lines.push(`Failure evidence: ${parts.join(', ')}, ${(bytes / 1048576).toFixed(1)} MB. ` +
        'Open a trace with `npx playwright show-trace <trace.zip>` or at trace.playwright.dev.', '');
    }
  }

  const name = `\`${escapeMarkdown(artifact).replace(/`/g, '')}\``;
  const where = runUrl ? `[this run page](${runUrl})` : 'this run page';
  const kept = retentionDays ? ` (kept ${Number(retentionDays) || retentionDays} days)` : '';
  const section = `the Artifacts section at the bottom of ${where}`;
  if (uploadOutcome === 'failure') {
    lines.push(`Artifact ${name}: the upload step failed (see its log), so it may be missing or incomplete; check ${section}.`, '');
  } else if (uploadOutcome === 'skipped' || uploadOutcome === 'cancelled') {
    lines.push(`Artifact ${name}: not uploaded (upload step ${uploadOutcome}).`, '');
  } else if (/^https:\/\/[^\s()<>]+$/.test(artifactUrl || '')) {
    lines.push(`Artifact: [${name}](${artifactUrl})${kept}, also in ${section}.`, '');
  } else {
    lines.push(`Artifact: ${name}${kept}: download from ${section} (none if no report file was produced).`, '');
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const options = { reports: [], steps: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report') {
      const [kind, file, next] = argv.slice(i + 1, i + 4);
      if (!KINDS.includes(kind) || !file) throw new Error(`--report needs <${KINDS.join('|')}> <path> [label], got "${kind}"`);
      // The label is optional: the next argument is one unless it is the next option (QA-CI13-4).
      const hasLabel = next !== undefined && !next.startsWith('--');
      options.reports.push({ kind, file, label: hasLabel ? next : file });
      i += hasLabel ? 3 : 2;
    } else if (arg === '--step') {
      const [label, outcome] = argv.slice(i + 1, i + 3);
      if (!label || outcome === undefined) throw new Error('--step needs <label> <outcome>');
      options.steps.push({ label, outcome });
      i += 2;
    } else if (['--title', '--artifact', '--retention-days', '--evidence', '--artifact-url', '--upload-outcome'].includes(arg)) {
      if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`);
      options[arg.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`unknown argument "${arg}"`);
    }
  }
  if (!options.title || !options.artifact) throw new Error('--title and --artifact are required');
  return options;
}

function summarize(argv, env = process.env) {
  const options = parseArgs(argv);
  workspaceDir = env.GITHUB_WORKSPACE || null;
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : null;
  return render({
    title: options.title,
    artifact: options.artifact,
    retentionDays: options.retentionDays,
    reports: options.reports.map(readReport),
    evidence: options.evidence ? countEvidence(options.evidence) : null,
    runUrl,
    steps: options.steps,
    artifactUrl: options.artifactUrl,
    uploadOutcome: options.uploadOutcome,
  });
}

function main() {
  let markdown;
  try {
    markdown = summarize(process.argv.slice(2));
  } catch (error) {
    markdown = `> ci-summary: could not write the summary (${escapeMarkdown(error.message)}); see the job log.\n`;
    console.log(`::warning::ci-summary: ${error.message}`);
  }
  try {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    else process.stdout.write(markdown);
  } catch (error) {
    console.log(`::warning::ci-summary: could not write $GITHUB_STEP_SUMMARY (${error.message})`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.log(`::warning::ci-summary: ${error && error.message}`);
  }
  process.exitCode = 0;
}

module.exports = { summarize, parseCucumber, parsePlaywright, parseJest, parseJunit, escapeMarkdown, countEvidence, MAX_FAILURES };
