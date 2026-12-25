// @vitest-environment node
// (it reads files and needs no DOM; jsdom's URL would also refuse import.meta.url's file: URL)
//
// The web palette (spec dev/docs/15-palette-spec.md): the brand colours live in one place, the
// custom properties on :root in Global.css (NFR-P2, AC-16), and the purple they replaced never
// comes back (NFR-P3, AC-14, AC-15). What the checks catch, and what they leave to review, is
// listed in the spec, NFR-P3 and section 10.2.
//
// This file is under src/, which it scans, so it never writes a colour in a spelling it looks
// for: the values below are bare hex digits, and every spelling is built from them at run time.
// A failure lists "file:line: value".
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const WEB_DIR = fileURLToPath(new URL('..', import.meta.url));
const SRC_DIR = join(WEB_DIR, 'src');
const PUBLIC_DIR = join(WEB_DIR, 'public');
const INDEX_HTML = join(WEB_DIR, 'index.html');
const GLOBAL_CSS = join(SRC_DIR, 'Global.css');
const MANIFEST = join(PUBLIC_DIR, 'manifest.json');

/** @param {string} hex - hex digits only */
const hash = (hex) => `#${hex}`;

/** The purple of the old palette (NFR-P3), banned in any spelling the checks know. */
const BANNED = ['7D40E7', '8E4DFF', '6931CA', '5A2EA6', '5B2DB3', 'EFE6FF'].map(hash);

/** Spec 15 section 7, the web tokens (the primary tint is mobile only). */
const SPEC_TOKENS = {
  'color-primary': hash('106902'),
  'color-primary-hover': hash('0C5201'),
  'color-secondary': hash('023c69'),
  'color-secondary-hover': hash('012A4A'),
};

/** Files that must be text: one with a NUL byte or that is no valid UTF-8 is reported. */
const TEXT_EXTENSIONS = new Set([
  '.css', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.json', '.html', '.txt', '.svg', '.md',
  '.webmanifest', '.xml',
]);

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
 * @param {Buffer} buffer
 * @returns {string|null} the buffer as UTF-8, or null when it is no valid UTF-8
 */
function utf8(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return null; // the caller tells binary files from unreadable text files
  }
}

/**
 * Reads a file as text: UTF-16 with a byte order mark, else UTF-8. A file of another type that
 * is not UTF-8 text (the icons and logos in public/) is binary and skipped; a text file that
 * cannot be read (UTF-16 without a byte order mark, another encoding) is a problem, never
 * skipped, so no spelling hides in it.
 * @param {string} file
 * @returns {{ text?: string, problem?: string }}
 */
function decode(file) {
  const buffer = readFileSync(file);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)) };
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buffer.subarray(2)) };
  const text = utf8(buffer);
  if (text !== null && !text.includes('\0')) return { text };
  return TEXT_EXTENSIONS.has(extname(file).toLowerCase())
    ? { problem: 'not UTF-8 or UTF-16 with a byte order mark' }
    : {};
}

/** The files NFR-P3 names: src/, index.html and the files in public/, each decoded once. */
function readScanned() {
  return [...filesUnder(SRC_DIR), INDEX_HTML, ...filesUnder(PUBLIC_DIR)]
    .map((file) => ({ file, ...decode(file) }));
}

/** The text files NFR-P3 names. */
const scannedFiles = () => readScanned().filter(({ text }) => text !== undefined);

/**
 * One regular expression for every spelling of the colours, in any letter case: hex (also with
 * an alpha pair after it), rgb() and rgba() with commas or spaces, and the hex numbers 0xRRGGBB,
 * 0xRRGGBBAA and 0xAARRGGBB (in JavaScript, e.g. for a canvas). No decimal numbers: CSS and the
 * DOM take no numeric colours, and decimals matched ordinary numbers in fractions (QA-PAL-7).
 * @param {string[]} values - "#RRGGBB"
 * @returns {RegExp}
 */
function spellings(values) {
  const separator = '(?:\\s*,\\s*|\\s+)';
  return new RegExp(values.flatMap((value) => {
    const hex = value.slice(1).toLowerCase();
    const [red, green, blue] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
    return [
      hash(hex),
      `\\brgba?\\(\\s*${red}${separator}${green}${separator}${blue}(?![\\d.])`,
      `\\b0x(?:${hex}(?:[0-9a-f]{2})?|[0-9a-f]{2}${hex})\\b`,
    ];
  }).join('|'), 'gi');
}

/**
 * Each match of pattern in text, as "file:line: match".
 * @param {string} file
 * @param {string} text
 * @param {RegExp} pattern - global
 * @returns {string[]}
 */
function occurrences(file, text, pattern) {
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

/** A file's text as the checks read it: CSS without comments, Global.css also without :root. */
function checkedText({ file, text }) {
  if (file === GLOBAL_CSS) return withoutComments(text).replace(ROOT_BLOCK, '');
  return file.endsWith('.css') ? withoutComments(text) : text;
}

const lowerCased = (tokens) => Object.fromEntries(
  Object.entries(tokens).map(([name, value]) => [name, value.toLowerCase()]));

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

  it('can read every text file it scans', () => {
    const problems = readScanned()
      .filter(({ problem }) => problem)
      .map(({ file, problem }) => `${relative(WEB_DIR, file)}: ${problem}`);
    expect(problems).toEqual([]);
  });

  it('has no purple of the old palette left, in any spelling (NFR-P3, AC-14)', () => {
    const pattern = spellings(BANNED);
    const found = scannedFiles().flatMap(({ file, text }) => occurrences(file, text, pattern));
    expect(found).toEqual([]);
  });

  it('defines spec 15\'s tokens on :root in Global.css (section 7)', () => {
    expect(lowerCased(themeTokens())).toEqual(lowerCased(SPEC_TOKENS));
  });

  // AC-16: changing a token in Global.css changes every use. index.html and manifest.json cannot
  // read custom properties, so they repeat the primary value, and must stay equal to it (FR-P3).
  it('writes the token values nowhere but Global.css\'s :root, the theme colours excepted (AC-16)', () => {
    const tokens = themeTokens();
    const pattern = spellings(Object.values(tokens));
    const found = scannedFiles().flatMap(({ file, text }) => {
      let rest = checkedText({ file, text });
      if (file === INDEX_HTML) {
        const meta = /<meta\s+name="theme-color"\s+content="([^"]*)"\s*\/?>/;
        expect(text).toMatch(meta);
        expect(text.match(meta)[1].toLowerCase()).toBe(tokens['color-primary'].toLowerCase());
        rest = text.replace(meta, '');
      } else if (file === MANIFEST) {
        expect(JSON.parse(text).theme_color.toLowerCase()).toBe(tokens['color-primary'].toLowerCase());
        rest = text.replace(/"theme_color"\s*:\s*"[^"]*"/, '');
      }
      return occurrences(file, rest, pattern);
    });
    expect(found).toEqual([]);
  });

  // A second definition, in another stylesheet, in Global.css outside :root or in a style
  // attribute, would override a token silently (QA-PAL-1). Elsewhere a brand property name may
  // only be read, with var().
  it('defines the brand custom properties only on Global.css\'s :root', () => {
    const elsewhere = scannedFiles().flatMap(({ file, text }) => {
      const uses = new RegExp(`(var\\(\\s*)?--color-[\\w-]+`, 'g');
      const lines = checkedText({ file, text }).split('\n');
      return lines.flatMap((line, index) => [...line.matchAll(uses)]
        .filter((match) => match[1] === undefined)
        .map((match) => `${relative(WEB_DIR, file)}:${index + 1}: ${match[0]}`));
    });
    expect(elsewhere).toEqual([]);
  });

  // A misspelt name, in a stylesheet or in a style written in JavaScript, would leave the colour
  // unset without any error.
  it('uses only custom properties Global.css defines, and every one of them', () => {
    const defined = Object.keys(themeTokens()).map((name) => `--${name}`);
    const used = new Set();
    const undefinedUses = scannedFiles()
      .flatMap(({ file, text }) => [...checkedText({ file, text }).matchAll(/var\(\s*(--[\w-]+)/g)]
        .map((match) => {
          used.add(match[1]);
          return defined.includes(match[1]) ? null : `${relative(WEB_DIR, file)}: ${match[1]}`;
        })
        .filter(Boolean));
    expect(undefinedUses).toEqual([]);
    expect([...used].sort()).toEqual([...defined].sort());
  });
});
