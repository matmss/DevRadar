// QA, spec 17 (b) review: the name users see is "DevRadar" wherever the platform can take it from.
//
// QA-DC-3: dev/tests/mobile/config.test.js (R9) reads the five values of AC-8 with a first-match
// regex on the raw files, so it passes while users still see "mobile" in three cases that need no
// prebuild, only an ordinary hand edit (each planted in a scratch copy, config.test.js stayed green):
//   - an android:label on MainActivity (the launcher entry and Recents show the launcher activity's
//     own label before the application's);
//   - a localized strings.xml (res/values-pt-rBR/, natural for a pt-BR app) with app_name "mobile":
//     every phone set to that language shows it;
//   - an Info.plist whose first CFBundleDisplayName sits in an XML comment: the regex reads the
//     comment, iOS reads the real entry after it.
// It also does not look at iOS's localized InfoPlist.strings, which override CFBundleDisplayName
// per language. These checks read the same checked-in files, comment-aware and over every
// resource directory. Run: `npm run unit` in qa/mobile-tests.
const fs = require('fs');
const path = require('path');

const MOBILE_DIR = path.resolve(__dirname, '../../../dev/mobile');
const RES_DIR = path.join(MOBILE_DIR, 'android/app/src/main/res');
const IOS_DIR = path.join(MOBILE_DIR, 'ios');
const DISPLAY_NAME = 'DevRadar';

const read = (file) => fs.readFileSync(file, 'utf8');
const withoutXmlComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '');

/** Every file under `dir` whose name passes `keep`, skipping build output and CocoaPods. */
function filesUnder(dir, keep) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['Pods', 'build', 'node_modules', '.gradle'].includes(entry.name)) continue;
      found.push(...filesUnder(full, keep));
    } else if (keep(entry.name, full)) {
      found.push(full);
    }
  }
  return found;
}

describe('app display name, every place the platform reads it (spec 17 R5, QA-DC-3)', () => {
  it('no Android activity carries a label of its own other than @string/app_name', () => {
    const manifest = withoutXmlComments(read(path.join(MOBILE_DIR, 'android/app/src/main/AndroidManifest.xml')));
    const application = manifest.match(/<application\b[^>]*>/);
    expect(application && application[0]).toMatch(/android:label="@string\/app_name"/);
    const labels = [...manifest.matchAll(/<(activity|activity-alias)\b[^>]*?android:label="([^"]*)"/g)]
      .map(([, tag, label]) => ({ tag, label }))
      .filter(({ label }) => label !== '@string/app_name');
    expect(labels).toEqual([]);
  });

  it('every Android resource that defines app_name says DevRadar, localized ones included', () => {
    const files = fs.readdirSync(RES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^values(-|$)/.test(entry.name))
      .flatMap((entry) => filesUnder(path.join(RES_DIR, entry.name), (name) => name.endsWith('.xml')));
    const definitions = files.flatMap((file) => [...withoutXmlComments(read(file))
      .matchAll(/<string\b[^>]*\bname="app_name"[^>]*>([^<]*)<\/string>/g)]
      .map((match) => ({ file: path.relative(RES_DIR, file), value: match[1].trim() })));
    expect(definitions.length).toBeGreaterThanOrEqual(1);
    expect(definitions.filter(({ value }) => value !== DISPLAY_NAME)).toEqual([]);
  });

  it('Info.plist holds CFBundleDisplayName and CFBundleName once each, outside comments, as DevRadar', () => {
    const plist = withoutXmlComments(read(path.join(IOS_DIR, 'mobile/Info.plist')));
    for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
      const values = [...plist.matchAll(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, 'g'))].map((m) => m[1]);
      expect({ key, values }).toEqual({ key, values: [DISPLAY_NAME] });
    }
  });

  it('no localized InfoPlist.strings gives the iOS app another name', () => {
    const others = filesUnder(IOS_DIR, (name) => name === 'InfoPlist.strings')
      .flatMap((file) => [...read(file).matchAll(/"?(CFBundleDisplayName|CFBundleName)"?\s*=\s*"([^"]*)"/g)]
        .map(([, key, value]) => ({ file: path.relative(IOS_DIR, file), key, value })))
      .filter(({ value }) => value !== DISPLAY_NAME);
    expect(others).toEqual([]);
  });
});
