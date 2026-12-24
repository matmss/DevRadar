#!/usr/bin/env node
/**
 * Builds the body of the one PR comment that links a PR run's artifacts (pr.yml job `pr-comment`;
 * user decision 2026-12-24, which reverses spec 13's "no PR comment", dev/docs/13-ci-artifacts-spec.md
 * section 8).
 *
 *   node qa/scripts/ci-pr-comment.js --needs <needs.json> --artifacts <artifacts.json> \
 *     --run-url <url> --sha <commit> [--attempt N] [--retention-days N]
 *
 * <needs.json> is `${{ toJSON(needs) }}` (each job's `result`), <artifacts.json> the answer of
 * `GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts`. The Markdown goes to stdout.
 * The comment starts with MARKER, which is how the workflow finds and updates it.
 *
 * Dependency-free and token-free on purpose: the workflow lists the artifacts and posts the
 * comment in separate steps, so this script (PR code) never sees the token. It never fails
 * (exit code 0): an unreadable file shows as "unknown" or "not uploaded".
 */
const fs = require('fs');

const MARKER = '<!-- devradar-ci-artifacts -->';

// pr.yml job id, its check name (a required status check), its artifact.
const JOBS = [
  ['backend', 'Backend (unit + functional + integration)', 'backend-report'],
  ['web-unit', 'Web unit (Vitest)', 'web-unit-report'],
  ['mobile-unit', 'Mobile unit (Jest, jest-expo)', 'mobile-unit-report'],
  ['web', 'Web (functional, real backend + real Mongo)', 'web-report'],
];

const RESULTS = {
  success: '✅ passed',
  failure: '❌ failed',
  cancelled: '⚪ cancelled',
  skipped: '⚪ skipped',
};

const formatSize = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

// The newest artifact with this name (a re-run attempt uploads again under the same name).
const findArtifact = (artifacts, name) =>
  artifacts
    .filter((a) => a && a.name === name)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];

const artifactCell = (artifact, runUrl) => {
  if (!artifact) return 'not uploaded';
  if (artifact.expired) return `${artifact.name} (expired)`;
  const url = `${runUrl}/artifacts/${artifact.id}`;
  const size = formatSize(artifact.size_in_bytes);
  return `[${artifact.name}](${url})${size ? ` (${size})` : ''}`;
};

function buildBody({ needs, artifacts, runUrl, sha, attempt, retentionDays }) {
  const list = Array.isArray(artifacts) ? artifacts : [];
  const rows = JOBS.map(([id, check, name]) => {
    const result = needs && needs[id] ? RESULTS[needs[id].result] || 'unknown' : 'unknown';
    return `| ${check} | ${result} | ${artifactCell(findArtifact(list, name), runUrl)} |`;
  });
  const shortSha = String(sha || '').slice(0, 7);
  const run = attempt && Number(attempt) > 1 ? `[run](${runUrl}), attempt ${attempt}` : `[run](${runUrl})`;
  return [
    MARKER,
    '### CI reports',
    '',
    `Latest ${run}${shortSha ? ` on \`${shortSha}\`` : ''}. Artifacts are kept ${retentionDays} days.`,
    '',
    '| Check | Result | Report |',
    '|---|---|---|',
    ...rows,
    '',
    'Each artifact is a zip: download it, unzip it and open the HTML locally. How to read them: `qa/docs/04-qa-process.md` section 11. This comment is updated on every run.',
    '',
  ].join('\n');
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

function parseArgs(argv) {
  const args = { retentionDays: 14 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--needs') args.needsFile = value;
    else if (key === '--artifacts') args.artifactsFile = value;
    else if (key === '--run-url') args.runUrl = value;
    else if (key === '--sha') args.sha = value;
    else if (key === '--attempt') args.attempt = value;
    else if (key === '--retention-days') args.retentionDays = Number(value) || 14;
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  const needs = args.needsFile ? readJson(args.needsFile) : undefined;
  const answer = args.artifactsFile ? readJson(args.artifactsFile) : undefined;
  return buildBody({
    needs,
    artifacts: answer && answer.artifacts,
    runUrl: args.runUrl || '',
    sha: args.sha,
    attempt: args.attempt,
    retentionDays: args.retentionDays,
  });
}

if (require.main === module) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (err) {
    process.stdout.write(`${MARKER}\n### CI reports\n\nCould not build this comment (${err && err.name}). The artifacts are on the run page.\n`);
  }
}

module.exports = { MARKER, JOBS, buildBody, formatSize, main };
