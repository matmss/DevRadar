// The app's brand colours, in one place (spec dev/docs/15-palette-spec.md, section 7): change a
// value here and every use follows. Only the brand tokens live here; greys, white, the error and
// destructive red and the success green stay where they are used.
// Roles: filled controls, the header, the status bar, the sign-in icon and spinners use primary;
// text, link and outlined controls use secondary; destructive controls stay red.
// dev/tests/mobile/theme.test.js checks that these values appear nowhere else in src/ or App.js
// and that the old purple never comes back.

/** Brand colours. */
export const colors = {
  /** Green: header, status bar, filled buttons, brand icon, spinners. */
  primary: '#106902',
  /** Blue: text buttons, outlined buttons (border and label), the tech chip remove control. */
  secondary: '#023c69',
  /** Light green: tech chip background. */
  primaryTint: '#E7F0E7',
};
