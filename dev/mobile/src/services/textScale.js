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
