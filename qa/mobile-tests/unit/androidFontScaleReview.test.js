// QA, spec 16 review (dev/docs/16-map-screen-usability-spec.md R10, AC-8): "A text size change made
// while the app is open takes effect on returning to it, without a relaunch."
//
// QA-MS-1: on Android a change of the system font size is a configuration change (fontScale). An
// activity that does not list `fontScale` in android:configChanges is destroyed and created again
// by the system. React Native then stops the app's surface (ReactDelegate.onHostDestroy ->
// unloadApp -> reactSurface.stop()) and starts a new one (loadApp): the whole React tree mounts
// again. The map screen comes back at the new size, but as after a relaunch: the session is
// checked again (GET /auth/me; "unavailable" if the backend can't be reached), the position is
// read again, and the search, its results, the list view, the typed techs, the live subscription
// and the banner's "Agora não" are gone.
//
// With `fontScale` listed, React Native 0.86 handles the change in place:
// ReactHostImpl.onConfigurationChanged re-reads the display metrics and re-lays out every surface
// (feature flag enableFontScaleChangesUpdatingLayout, on by default), and DeviceInfoModule's
// onHostResume emits the new fontScale to useWindowDimensions(), which the header, the list rows
// and the banner read. DEV's routes.test.js "a text size change while the app is open applies
// without a relaunch (R10, AC-8)" changes Dimensions in place, which models iOS; on Android that
// event never comes to a live tree today.
//
// User decision 2026-12-26 (after the device check of the fix): `fontScale` is NOT listed. With it,
// a live change (1.0 -> 1.3 on the Pixel 6a emulator) keeps the state, but React Native 0.86 does
// not re-measure the text already on screen: "Meu perfil" drew as "Meu", "Sair" as "Sa", the toggle
// and the row button as "Ver", and the row bio was clipped, until the app restarted. Without it the
// screen is re-created (search, list and typed techs lost) and drawn correctly; the user chose
// correct drawing over kept state. Spec 16 R10 and AC-8 are iOS only now. This file now guards that
// the line stays out (the expectation below is the opposite of QA's original one).
//
// Original note: spec 16 section 3 rules out native changes (no edits under android/), so the fix needs a PO
// decision: list `fontScale` (a hand edit a prebuild drops, like the Detox wiring) or narrow R10 /
// AC-8 to iOS. A device check either way: Pixel 6a emulator, search "ReactJS", open the list, set
// Settings > Display > Font size, return to the app.
const fs = require('fs');
const path = require('path');

const MANIFEST = path.resolve(__dirname, '../../../dev/mobile/android/app/src/main/AndroidManifest.xml');

/** The `android:configChanges` of the activity named `name`, as a list. */
function configChangesOf(manifest, name) {
  const activities = manifest.match(/<activity\b[^>]*>/g) || [];
  const activity = activities.find((tag) => new RegExp(`android:name="${name.replace('.', '\\.')}"`).test(tag));
  if (!activity) throw new Error(`No activity ${name} in ${MANIFEST}`);
  const match = activity.match(/android:configChanges="([^"]*)"/);
  return match ? match[1].split('|') : [];
}

describe('@regression @P2 QA-MS-1: a font size change on Android keeps the running app (R10, AC-8)', () => {
  const manifest = fs.readFileSync(MANIFEST, 'utf8');

  it('control: MainActivity already handles the other changes in place (rotation, dark mode)', () => {
    expect(configChangesOf(manifest, '.MainActivity')).toEqual(expect.arrayContaining(['orientation', 'screenSize', 'uiMode']));
  });

  it('MainActivity does not list fontScale in android:configChanges: the system re-creates it, so the text is measured again (user decision 2026-12-26)', () => {
    expect(configChangesOf(manifest, '.MainActivity')).not.toContain('fontScale');
  });
});
