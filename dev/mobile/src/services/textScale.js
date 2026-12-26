// How far the map screen's texts follow the system text size (spec
// dev/docs/16-map-screen-usability-spec.md R1 to R3, R9, R14). Font scaling stays on everywhere
// and no app-wide default is set: only the elements of R3 pass one of these caps as their
// `maxFontSizeMultiplier`, and content (the list rows, the list's empty state) has none.

// The search field, "Ver lista" / "Ver mapa", the search error and the no-profile banner: 200%,
// WCAG 1.4.4, so these fixed controls never push the results off screen.
export const CONTROL_TEXT_CAP = 2;

// The map's native header (title, "Meu perfil", "Sair", the username): a navigation bar has a
// fixed height (spec 16 Q1).
export const HEADER_TEXT_CAP = 1.5;

// Above this system font scale the header shows no username; "Meu perfil" says who is signed in
// at every size (R9).
export const HEADER_USERNAME_MAX_SCALE = 1.3;

// From this system font scale a list row puts "Ver perfil" below the details and shows the whole
// bio (R14).
export const STACKED_ROW_MIN_SCALE = 1.5;

// The no-profile banner is never taller than this share of the map screen (below the header),
// bottom safe area included; above it, it scrolls inside itself (R4, R5, spec 16 Q5).
export const BANNER_MAX_SHARE = 0.4;

/**
 * @param {number} fontScale the system font scale (useWindowDimensions().fontScale)
 * @returns {boolean} whether the header shows the signed-in username (R9)
 */
export function headerShowsUsername(fontScale) {
  return !(fontScale > HEADER_USERNAME_MAX_SCALE);
}

// The header's width budget (R7, R8), from conservative estimates of the texts' widths at font
// scale 1 (Android: title Roboto Medium 20 sp about 86 dp, "Meu perfil" + "Sair" bold 16 sp about
// 100 dp; iOS: SF 17 pt semibold about 77 pt, the buttons about 105 pt). The title and the right
// side are separate native views, so the title cannot take width back from the username: the
// username's maximum width leaves the title and both buttons their room instead.
const HEADER_SIDES = 40; // the bar's insets (16 + 16) and the gap before the right side
const HEADER_TITLE_AT_1 = 90;
const HEADER_BUTTON_TEXTS_AT_1 = 105;
const HEADER_BUTTON_PADDING = 32; // 8 + 8 per button
const HEADER_USERNAME_GAP = 8; // the username's marginRight
export const HEADER_USERNAME_MAX_WIDTH = 120;
// Narrower than this, the username could not show a letter and its ellipsis: not shown.
export const HEADER_USERNAME_MIN_WIDTH = 24;

/**
 * The widest the header's username may be so that "DevRadar" and both buttons keep their room
 * (R8: the title whole on screens 375 pt / dp wide or more). With the default caps this is 100 at
 * 375 wide and scale 1, 41 at 375 and 1.3, 77 at 411 (Pixel 6a) and 1.3.
 * @param {number} windowWidth in pt / dp
 * @param {number} fontScale
 * @returns {number} 0 when there is no room (the username is then not shown)
 */
export function headerUsernameMaxWidth(windowWidth, fontScale) {
  const scale = Math.min(Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1, HEADER_TEXT_CAP);
  const room = windowWidth - HEADER_SIDES - (HEADER_TITLE_AT_1 + HEADER_BUTTON_TEXTS_AT_1) * scale
    - HEADER_BUTTON_PADDING - HEADER_USERNAME_GAP;
  const width = Math.min(HEADER_USERNAME_MAX_WIDTH, Math.floor(room));
  return width >= HEADER_USERNAME_MIN_WIDTH ? width : 0;
}

/**
 * @param {number} fontScale
 * @returns {boolean} whether a list row stacks "Ver perfil" below its details (R14)
 */
export function rowIsStacked(fontScale) {
  return fontScale >= STACKED_ROW_MIN_SCALE;
}

/**
 * @param {number} screenHeight the map screen's height below the header, in pt / dp
 * @returns {number} the banner's maximum height, bottom safe area included (R4)
 */
export function bannerMaxHeight(screenHeight) {
  return Math.floor(screenHeight * BANNER_MAX_SHARE);
}

/**
 * A React key for the capped pieces of the screen (spec 16 R10, QA-MS-6). On iOS a text size
 * change made while the app is open re-measures uncapped text, but text with
 * `maxFontSizeMultiplier` (and the header's custom views) keeps its old box with the bigger font,
 * clipped, until it mounts again. These pieces are stateless, so they are keyed by the font scale
 * and mount fresh at the new size; the screens' state, the map and the search field never are.
 * Each piece has its own name, so keyed siblings never share a key (QA-MS-7: a shared key left old
 * copies on screen after each change).
 * @param {string} name the piece, unique among its siblings (e.g. 'toggle')
 * @param {number} fontScale useWindowDimensions().fontScale
 * @returns {string}
 */
export function textScaleKey(name, fontScale) {
  return `${name}-text-scale-${fontScale}`;
}
