// The map screen's list of nearby devs (spec dev/docs/12-nearby-list-spec.md, BUG-017): the same
// `devs` the map shows (Main.js), nearest first. Presentation only: nothing here filters, merges or
// fetches (services/devList.js does the merging).
import { githubLoginOf } from './githubLogin';

// MongoDB's 2dsphere queries measure on a sphere of this radius, as the backend's
// utils/calculateDistance.js does (BUG-002).
const EARTH_RADIUS_KM = 6378.1;

export const NEARBY_MESSAGES = {
  showList: 'Ver lista',
  showMap: 'Ver mapa',
  listShown: 'Mostrando a lista de devs',
  mapShown: 'Mostrando o mapa',
  empty: 'Nenhum dev encontrado por aqui. Tente outras techs ou outra região.',
  noName: 'Dev sem nome',
  noProfile: 'Perfil do GitHub indisponível',
  profileAvailable: 'Perfil do GitHub disponível',
  noTechs: 'Nenhuma tech informada',
  openProfile: 'Ver perfil',
};

const toRadians = (degrees) => degrees * (Math.PI / 180);

/**
 * Great-circle (haversine) distance in km.
 * @param {{ latitude: number, longitude: number }} from
 * @param {{ latitude: number, longitude: number }} to
 * @returns {number} NaN if a coordinate is not a number
 */
export function distanceKm(from, to) {
  const dLat = toRadians(to.latitude - from.latitude);
  const dLon = toRadians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(from.latitude)) * Math.cos(toRadians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * @param {{ location?: { coordinates?: unknown } }} dev
 * @returns {{ latitude: number, longitude: number } | null} GeoJSON [longitude, latitude]
 */
function positionOf(dev) {
  const coordinates = dev && dev.location && dev.location.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2 || !coordinates.every(Number.isFinite)) return null;
  return { latitude: coordinates[1], longitude: coordinates[0] };
}

/**
 * The name the list (and the callout) shows.
 * @param {{ name?: unknown }} dev
 * @returns {string}
 */
export function displayNameOf(dev) {
  return dev.name || NEARBY_MESSAGES.noName;
}

/**
 * The techs as the callout shows them.
 * @param {{ techs?: unknown }} dev
 * @returns {string}
 */
export function techsTextOf(dev) {
  return Array.isArray(dev.techs) ? dev.techs.join(', ') : '';
}

/**
 * @param {{ bio?: unknown }} dev
 * @returns {string | null} the bio, or null when there is none to show
 */
export function bioOf(dev) {
  return typeof dev.bio === 'string' && dev.bio.trim() !== '' ? dev.bio : null;
}

/**
 * What a screen reader says for a row: name, techs, bio (if any), and whether the GitHub
 * profile can be opened (the button that opens it is the next element).
 * @param {object} dev
 * @returns {string}
 */
export function rowAccessibilityLabel(dev) {
  const techs = techsTextOf(dev);
  const bio = bioOf(dev);
  return [
    displayNameOf(dev),
    techs ? `Techs: ${techs}` : NEARBY_MESSAGES.noTechs,
    ...(bio ? [bio] : []),
    githubLoginOf(dev) ? NEARBY_MESSAGES.profileAvailable : NEARBY_MESSAGES.noProfile,
  ].join('. ');
}

/**
 * @param {object} dev
 * @returns {string} the profile button's label; it starts with the visible "Ver perfil" (Label in
 *   Name, QA-N17-2)
 */
export function profileAccessibilityLabel(dev) {
  return `Ver perfil de ${displayNameOf(dev)} no GitHub`;
}

/**
 * What is announced after a search.
 * @param {number} count
 * @returns {string}
 */
export function resultCountMessage(count) {
  if (count === 0) return 'Nenhum dev encontrado';
  if (count === 1) return '1 dev encontrado';
  return `${count} devs encontrados`;
}

/**
 * The devs nearest first from `centre`; equal distances by the shown name, then by _id, so the
 * order never depends on arrival. A dev without a usable position goes last.
 * @param {object[]} devs
 * @param {{ latitude: number, longitude: number } | null} centre
 * @returns {object[]} a new array (`devs` is not changed)
 */
export function sortNearestFirst(devs, centre) {
  const entries = devs.map((dev) => {
    const position = positionOf(dev);
    const distance = centre && position ? distanceKm(centre, position) : NaN;
    return {
      dev,
      distance: Number.isFinite(distance) ? distance : Infinity,
      name: String(displayNameOf(dev)),
      id: String(dev._id),
    };
  });
  entries.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance < b.distance ? -1 : 1;
    const byName = a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
    if (byName !== 0) return byName;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  return entries.map((entry) => entry.dev);
}
