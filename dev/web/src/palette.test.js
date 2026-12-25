// @vitest-environment node
// (it reads files and needs no DOM; jsdom's URL would also refuse import.meta.url's file: URL)
//
// The web palette (spec dev/docs/15-palette-spec.md): the brand colours live in one place, the
// custom properties on :root in Global.css (NFR-P2, AC-16), and the purple they replaced never
// comes back (NFR-P3, AC-14, AC-15).
//
// This file is under src/, which it scans, so it never writes a colour with its "#": the values
// below are bare hex digits and get their "#" from hash(). A failure lists "file:line: value".
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = fileURLToPath(new URL('..', import.meta.url));
const SRC_DIR = join(WEB_DIR, 'src');
const PUBLIC_DIR = join(WEB_DIR, 'public');
const INDEX_HTML = join(WEB_DIR, 'index.html');
const GLOBAL_CSS = join(SRC_DIR, 'Global.css');
const MANIFEST = join(PUBLIC_DIR, 'manifest.json');

/** @param {string} hex - hex digits only */
const hash = (hex) => `#${hex}`;

/** The purple of the old palette (NFR-P3), banned in any letter case. */
const BANNED = ['7D40E7', '8E4DFF', '6931CA', '5A2EA6', '5B2DB3', 'EFE6FF'].map(hash);

/** Spec 15 section 7, the web tokens (the primary tint is mobile only). */
const SPEC_TOKENS = {
  'color-primary': hash('106902'),
  'color-primary-hover': hash('0C5201'),
  'color-secondary': hash('023c69'),
  'color-secondary-hover': hash('012A4A'),
};

/**
 * Every file under dir, recursively.
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/**
 * The file's text, or null for a binary file (one with a NUL byte, as git decides), like the
 * icons and logos in public/.
 * @param {string} file
 * @returns {string|null}
 */
function textOf(file) {
  const buffer = readFileSync(file);
  return buffer.includes(0) ? null : buffer.toString('utf8');
}

/** The text files NFR-P3 names: src/, index.html and the text files in public/. */
function scannedFiles() {
  return [...filesUnder(SRC_DIR), INDEX_HTML, ...filesUnder(PUBLIC_DIR)]
    .map((file) => ({ file, text: textOf(file) }))
    .filter(({ text }) => text !== null);
}

/**
 * Each occurrence of any of the values in text, in any letter case, as "file:line: value" (the
 * value as written in the file).
 * @param {string} file
 * @param {string} text
 * @param {string[]} values
 * @returns {string[]}
 */
function occurrences(file, text, values) {
  const pattern = new RegExp(values.map((value) => value.replace(/[^0-9A-Za-z]/g, '\\$&')).join('|'), 'gi');
  const name = relative(WEB_DIR, file);
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(pattern)].map((match) => `${name}:${index + 1}: ${match[0]}`));
}

/** CSS without its comments. */
const withoutComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const ROOT_BLOCK = /:root\s*\{([^}]*)\}/;

/** The custom properties defined on :root in Global.css, name (without "--") to value. */
function themeTokens() {
  const block = withoutComments(readFileSync(GLOBAL_CSS, 'utf8')).match(ROOT_BLOCK);
  expect(block).not.toBeNull();
  return Object.fromEntries(
    [...block[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));
}

describe('web palette (spec 15)', () => {
  it('scans src/, index.html and the text files of public/', () => {
    const names = scannedFiles().map(({ file }) => relative(WEB_DIR, file));
    expect(names).toEqual(expect.arrayContaining([
      'index.html',
      join('public', 'manifest.json'),
      join('src', 'Global.css'),
      join('src', 'Sidebar.css'),
      join('src', 'App.jsx'),
    ]));
    // The icons and logos are binary and skipped.
    expect(names).not.toContain(join('public', 'logo192.png'));
  });

  it('has no purple of the old palette left (NFR-P3, AC-14)', () => {
    const found = scannedFiles().flatMap(({ file, text }) => occurrences(file, text, BANNED));
    expect(found).toEqual([]);
  });

  it('defines spec 15\'s tokens on :root in Global.css (section 7)', () => {
    expect(themeTokens()).toEqual(SPEC_TOKENS);
  });

  // AC-16: changing a token in Global.css changes every use. index.html and manifest.json cannot
  // read custom properties, so they repeat the primary value, and must stay equal to it (FR-P3).
  it('writes the token values nowhere but Global.css\'s :root, the theme colours excepted (AC-16)', () => {
    const tokens = themeTokens();
    const values = Object.values(tokens);
    const found = scannedFiles().flatMap(({ file, text }) => {
      let rest = text;
      if (file === GLOBAL_CSS) {
        rest = text.replace(ROOT_BLOCK, '');
      } else if (file === INDEX_HTML) {
        const meta = /<meta\s+name="theme-color"\s+content="([^"]*)"\s*\/?>/;
        expect(text).toMatch(meta);
        expect(text.match(meta)[1].toLowerCase()).toBe(tokens['color-primary'].toLowerCase());
        rest = text.replace(meta, '');
      } else if (file === MANIFEST) {
        expect(JSON.parse(text).theme_color.toLowerCase()).toBe(tokens['color-primary'].toLowerCase());
        rest = text.replace(/"theme_color"\s*:\s*"[^"]*"/, '');
      }
      return occurrences(file, rest, values);
    });
    expect(found).toEqual([]);
  });

  // A misspelt name would leave the colour unset without any error.
  it('uses only custom properties Global.css defines, and every one of them', () => {
    const defined = Object.keys(themeTokens()).map((name) => `--${name}`);
    const used = new Set();
    const undefinedUses = scannedFiles()
      .filter(({ file }) => file.endsWith('.css'))
      .flatMap(({ file, text }) => [...withoutComments(text).matchAll(/var\(\s*(--[\w-]+)/g)]
        .map((match) => {
          used.add(match[1]);
          return defined.includes(match[1]) ? null : `${relative(WEB_DIR, file)}: ${match[1]}`;
        })
        .filter(Boolean));
    expect(undefinedUses).toEqual([]);
    expect([...used].sort()).toEqual([...defined].sort());
  });
});
