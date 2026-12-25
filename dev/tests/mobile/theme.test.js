// src/theme.js, the app's palette (spec dev/docs/15-palette-spec.md): the brand colours live in
// that one module (NFR-P2, AC-16), and the purple they replaced never comes back to src/ or App.js
// (NFR-P3, AC-14, AC-15). A failure lists "file:line: value".
const fs = require('fs');
const path = require('path');

const { colors } = require('../../mobile/src/theme');

const MOBILE_DIR = path.join(__dirname, '../../mobile');
const SRC_DIR = path.join(MOBILE_DIR, 'src');
const THEME = path.join(SRC_DIR, 'theme.js');

/** The purple of the old palette (NFR-P3), banned in any letter case. */
const BANNED = ['#7D40E7', '#8E4DFF', '#6931CA', '#5A2EA6', '#5B2DB3', '#EFE6FF'];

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

/** The files NFR-P3 names, with their text: the text files in src/ and App.js. */
function scannedFiles() {
  return [...filesUnder(SRC_DIR), path.join(MOBILE_DIR, 'App.js')]
    .map((file) => ({ file, buffer: fs.readFileSync(file) }))
    // A file with a NUL byte is binary (as git decides), like an image, and is skipped.
    .filter(({ buffer }) => !buffer.includes(0))
    .map(({ file, buffer }) => ({ file, text: buffer.toString('utf8') }));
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

  it('has no purple of the old palette left (NFR-P3, AC-14)', () => {
    const found = scannedFiles().flatMap(({ file, text }) => occurrences(file, text, BANNED));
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
  it('writes the token values nowhere but src/theme.js (AC-16)', () => {
    const found = scannedFiles()
      .filter(({ file }) => file !== THEME)
      .flatMap(({ file, text }) => occurrences(file, text, Object.values(colors)));
    expect(found).toEqual([]);
  });

  // A misspelt name would be undefined, and React Native would silently draw the default colour.
  it('uses only tokens src/theme.js defines, and every one of them', () => {
    const used = new Set();
    const unknown = scannedFiles()
      .filter(({ file }) => file !== THEME)
      .flatMap(({ file, text }) => [...text.matchAll(/\bcolors\.(\w+)/g)]
        .map((match) => {
          used.add(match[1]);
          return Object.hasOwn(colors, match[1]) ? null : `${path.relative(MOBILE_DIR, file)}: colors.${match[1]}`;
        })
        .filter(Boolean));
    expect(unknown).toEqual([]);
    expect([...used].sort()).toEqual(Object.keys(colors).sort());
  });
});
