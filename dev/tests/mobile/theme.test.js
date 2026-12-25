// src/theme.js, the app's palette (spec dev/docs/15-palette-spec.md): the brand colours live in
// that one module (NFR-P2, AC-16), and the purple they replaced never comes back to src/ or App.js
// (NFR-P3, AC-14, AC-15). What the checks catch, and what they leave to review, is listed in the
// spec, NFR-P3 and section 10.2. A failure lists "file:line: value".
const fs = require('fs');
const path = require('path');
const { TextDecoder } = require('util');

const { colors } = require('../../mobile/src/theme');

const MOBILE_DIR = path.join(__dirname, '../../mobile');
const SRC_DIR = path.join(MOBILE_DIR, 'src');
const THEME = path.join(SRC_DIR, 'theme.js');

/** The purple of the old palette (NFR-P3), banned in any spelling the checks know. */
const BANNED = ['#7D40E7', '#8E4DFF', '#6931CA', '#5A2EA6', '#5B2DB3', '#EFE6FF'];

/** Files that must be text: one with a NUL byte or that is no valid UTF-8 is reported. */
const TEXT_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.json', '.txt', '.svg', '.md', '.xml']);

/**
 * Every file under dir, recursively.
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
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
 * is not UTF-8 text (an image) is binary and skipped; a text file that cannot be read (UTF-16
 * without a byte order mark, another encoding) is a problem, never skipped.
 * @param {string} file
 * @returns {{ text?: string, problem?: string }}
 */
function decode(file) {
  const buffer = fs.readFileSync(file);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)) };
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buffer.subarray(2)) };
  const text = utf8(buffer);
  if (text !== null && !text.includes('\0')) return { text };
  return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())
    ? { problem: 'not UTF-8 or UTF-16 with a byte order mark' }
    : {};
}

/** The files NFR-P3 names, src/ and App.js, each decoded once. */
function readScanned() {
  return [...filesUnder(SRC_DIR), path.join(MOBILE_DIR, 'App.js')].map((file) => ({ file, ...decode(file) }));
}

/** The text files NFR-P3 names. */
const scannedFiles = () => readScanned().filter(({ text }) => text !== undefined);

/**
 * One regular expression for every spelling of the colours, in any letter case: hex (also with
 * an alpha pair after it), rgb() and rgba() with commas or spaces, and numbers. React Native
 * draws a number as 0xRRGGBBAA (@react-native/normalize-colors, QA-PAL-6), so that one, with any
 * alpha, is caught; so are 0xRRGGBB (what one would write meaning the colour) and 0xAARRGGBB
 * (processColor's native output). Decimal numbers are caught for the opaque 0xRRGGBBFF and
 * 0xFFRRGGBB only, never inside a longer number or a fraction (QA-PAL-7: a coordinate like
 * -23.146537 is no colour); the short decimal of 0xRRGGBB is no colour on React Native and is
 * left out, it matched ordinary numbers.
 * @param {string[]} values - "#RRGGBB"
 * @returns {RegExp}
 */
function spellings(values) {
  const separator = '(?:\\s*,\\s*|\\s+)';
  const wholeNumber = (digits) => `(?<![\\w.])${digits}(?![\\w]|\\.\\d)`;
  return new RegExp(values.flatMap((value) => {
    const hex = value.slice(1).toLowerCase();
    const [red, green, blue] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
    return [
      `#${hex}`,
      `\\brgba?\\(\\s*${red}${separator}${green}${separator}${blue}(?![\\d.])`,
      `\\b0x(?:${hex}(?:[0-9a-f]{2})?|[0-9a-f]{2}${hex})\\b`,
      wholeNumber(parseInt(`${hex}ff`, 16)),
      wholeNumber(parseInt(`ff${hex}`, 16)),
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
  const name = path.relative(MOBILE_DIR, file);
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(pattern)].map((match) => `${name}:${index + 1}: ${match[0]}`));
}

describe('mobile palette (spec 15)', () => {
  it('scans src/ and App.js', () => {
    const names = scannedFiles().map(({ file }) => path.relative(MOBILE_DIR, file));
    expect(names).toEqual(expect.arrayContaining([
      'App.js',
      path.join('src', 'theme.js'),
      path.join('src', 'routes.js'),
      path.join('src', 'pages', 'MyProfile.js'),
      path.join('src', 'components', 'TechChips.js'),
    ]));
  });

  it('can read every text file it scans', () => {
    const problems = readScanned()
      .filter(({ problem }) => problem)
      .map(({ file, problem }) => `${path.relative(MOBILE_DIR, file)}: ${problem}`);
    expect(problems).toEqual([]);
  });

  it('has no purple of the old palette left, in any spelling (NFR-P3, AC-14)', () => {
    const pattern = spellings(BANNED);
    const found = scannedFiles().flatMap(({ file, text }) => occurrences(file, text, pattern));
    expect(found).toEqual([]);
  });

  it('holds spec 15\'s tokens (section 7; the hover shades are web only)', () => {
    expect(colors).toEqual({
      primary: '#106902',
      secondary: '#023c69',
      primaryTint: '#E7F0E7',
    });
  });

  // AC-16: changing a value in src/theme.js changes every use.
  it('writes the token values nowhere but src/theme.js, in any spelling (AC-16)', () => {
    const pattern = spellings(Object.values(colors));
    const found = scannedFiles()
      .filter(({ file }) => file !== THEME)
      .flatMap(({ file, text }) => occurrences(file, text, pattern));
    expect(found).toEqual([]);
  });

  // A misspelt name would be undefined, and React Native would silently draw the default colour.
  // colors.<name> and colors['<name>'] (also with ?.) are checked; a computed colors[name] cannot
  // be, so it is refused (QA-PAL-2).
  it('uses only tokens src/theme.js defines, and every one of them', () => {
    const used = new Set();
    const reads = /\bcolors(?:\??\.(\w+)|(?:\?\.)?\[\s*(['"`])(\w+)\2\s*\]|(?:\?\.)?(\[))/g;
    const unknown = scannedFiles()
      .filter(({ file }) => file !== THEME)
      .flatMap(({ file, text }) => [...text.matchAll(reads)]
        .map((match) => {
          const where = path.relative(MOBILE_DIR, file);
          if (match[4]) return `${where}: computed ${match[0]}...] (use colors.<name>)`;
          const name = match[1] || match[3];
          used.add(name);
          return Object.hasOwn(colors, name) ? null : `${where}: ${match[0]}`;
        })
        .filter(Boolean));
    expect(unknown).toEqual([]);
    expect([...used].sort()).toEqual(Object.keys(colors).sort());
  });
});
