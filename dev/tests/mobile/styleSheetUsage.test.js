// Every `StyleSheet.<name>` the app uses must exist in the installed React Native. A missing one is
// undefined, and spreading undefined into a style adds nothing without any error, in Jest as on a
// device: `...StyleSheet.absoluteFillObject` (gone in React Native 0.86) left the map screen's
// overlay under the map instead of over it (QA-MS-5).
const fs = require('fs');
const path = require('path');
const { StyleSheet } = require('react-native');

const SRC = path.join(__dirname, '..', '..', 'mobile', 'src');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(js|jsx|ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

const uses = sourceFiles(SRC).flatMap((file) => {
  const text = fs.readFileSync(file, 'utf8');
  return [...text.matchAll(/\bStyleSheet\.(\w+)/g)]
    .map((match) => [path.relative(SRC, file), match[1]]);
});

describe('StyleSheet members used by the app (QA-MS-5)', () => {
  it('finds the app\'s StyleSheet uses (the check is not vacuous)', () => {
    expect(uses.map(([, name]) => name)).toContain('create');
  });

  it('never uses StyleSheet.absoluteFillObject', () => {
    expect(uses.filter(([, name]) => name === 'absoluteFillObject')).toEqual([]);
  });

  it.each(uses)('%s: StyleSheet.%s exists', (_file, name) => {
    expect(StyleSheet[name]).toBeDefined();
  });
});
