#!/usr/bin/env node
/**
 * Keeps the web job's failure evidence under a size budget before it is uploaded (spec 13, AC-20).
 *
 *   node qa/scripts/ci-trim-evidence.js --max-mb 150 qa/web-tests/test-results qa/reports/web-html
 *
 * When the files under the given directories add up to more than --max-mb, Playwright traces
 * (`.zip` files: the only zips Playwright writes, since video is off) are deleted until they fit:
 * the directories in the order given, the largest trace first in each. Screenshots, reports and
 * everything else are never deleted. test-results/ goes first because the HTML report already
 * holds a copy of every trace in its data/ folder, so trimming it loses nothing; only a run that
 * is still too big loses traces from the HTML report too (the report then has no trace for those
 * tests, the screenshots stay).
 *
 * Dependency-free, prints one line (a `::warning::` when it deleted anything) and never fails
 * the job: exit code 0, whatever happens.
 */
const fs = require('fs');
const path = require('path');

function listFiles(dir) {
  const files = [];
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
        try {
          files.push({ file: full, bytes: fs.statSync(full).size });
        } catch (error) {
          // gone between readdir and stat
        }
      }
    }
  };
  walk(dir);
  return files;
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

/** Returns { totalBefore, totalAfter, removed: [{ file, bytes }] }; deletes the removed files. */
function trim(dirs, maxBytes, { remove = (file) => fs.rmSync(file, { force: true }) } = {}) {
  const perDir = dirs.map(listFiles);
  const totalBefore = perDir.flat().reduce((n, f) => n + f.bytes, 0);
  let total = totalBefore;
  const removed = [];
  for (const files of perDir) {
    const traces = files.filter((f) => /\.zip$/i.test(f.file)).sort((a, b) => b.bytes - a.bytes);
    for (const trace of traces) {
      if (total <= maxBytes) break;
      try {
        remove(trace.file);
        total -= trace.bytes;
        removed.push(trace);
      } catch (error) {
        // could not delete it: try the next one
      }
    }
  }
  return { totalBefore, totalAfter: total, removed };
}

function main(argv) {
  const dirs = [];
  let maxMb = NaN;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--max-mb') {
      maxMb = Number(argv[i + 1]);
      i += 1;
    } else {
      dirs.push(argv[i]);
    }
  }
  if (!(maxMb > 0) || dirs.length === 0) {
    console.log('::warning::ci-trim-evidence: usage: --max-mb <N> <dir> [<dir> ...]; nothing trimmed');
    return;
  }
  const { totalBefore, totalAfter, removed } = trim(dirs, maxMb * 1048576);
  if (removed.length === 0) {
    const over = totalAfter > maxMb * 1048576 ? ' (over the budget, but there is no trace left to delete)' : '';
    console.log(`ci-trim-evidence: ${mb(totalBefore)} of evidence and reports, budget ${maxMb} MB, nothing deleted${over}`);
  } else {
    console.log(`::warning::ci-trim-evidence: ${mb(totalBefore)} is over the ${maxMb} MB budget; deleted ${removed.length} ` +
      `trace(s) (${mb(totalBefore - totalAfter)}), largest first, screenshots kept; now ${mb(totalAfter)}`);
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.log(`::warning::ci-trim-evidence: ${error && error.message}`);
  }
  process.exitCode = 0;
}

module.exports = { trim, listFiles };
