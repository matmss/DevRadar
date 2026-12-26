// The signed-in user's own profile for "Meu perfil" (spec dev/docs/14-mobile-profile-spec.md):
// GET /devs/me, POST /devs, PUT /devs/me and DELETE /devs/me, and what each answer means on screen. Identity comes
// from the session token only (R1): the body is exactly techs, latitude and longitude (R2). The
// server's English `error` and `details` are never shown (R14). 401s are not handled here: the api
// service's interceptor ends the session (SessionContext.js), which leaves this screen.
import api from './api';
import { isProfileBusy, MESSAGES } from './authErrors';
import { splitTechs } from './techChips';

export const PROFILE_MESSAGES = {
  title: 'Meu perfil',
  loading: 'Carregando seu perfil...',
  loadFailed: 'Não foi possível carregar seu perfil.',
  retry: 'Tentar novamente',
  save: 'Salvar',
  update: 'Atualizar',
  saving: 'Salvando…',
  created: 'Perfil criado',
  updated: 'Perfil atualizado',
  alreadyRegistered: 'Você já tinha um perfil. Seus dados continuam no formulário: toque em "Atualizar" para salvar.',
  gone: 'Seu perfil não existe mais, cadastre-se novamente',
  conflict: 'O DevRadar associa este login do GitHub a outra conta. Saia e entre novamente.',
  conflictSignOut: 'Sair',
  invalid: 'O servidor recusou os dados. Revise as techs e a localização.',
  rateLimited: 'Muitas alterações em pouco tempo, tente novamente em alguns minutos.',
  busy: MESSAGES.profileBusy,
  unreachable: 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.',
  saveFailed: 'Não foi possível salvar o perfil, tente novamente.',
  // Delete (AC-19 to AC-22).
  delete: 'Excluir meu perfil',
  deleteConfirmation: 'Excluir seu perfil do DevRadar? Ele deixa de aparecer para outros devs.',
  confirmDelete: 'Confirmar exclusão',
  deleting: 'Excluindo…',
  cancelDelete: 'Cancelar',
  deleted: 'Perfil excluído',
  deleteFailed: 'Não foi possível excluir o perfil, tente novamente.',
  // The no-profile banner on the map (AC-2).
  banner: 'Você ainda não aparece para outros devs.',
  bannerCreate: 'Criar perfil',
  bannerDismiss: 'Agora não',
  // Location (R8 to R10).
  locationLabel: 'Localização',
  useDevice: 'Usar minha localização atual',
  useMapCentre: 'Usar o centro do mapa',
  sourceDevice: 'Sua posição atual',
  sourceMap: 'Centro do mapa',
  sourceSaved: 'Localização salva',
  disclosure: 'Sua localização fica visível para outros devs conectados ao DevRadar.',
  locating: 'Obtendo sua localização…',
  locationDenied: 'Permita o acesso à localização para usar sua posição atual.',
  locationBlocked: 'A localização está bloqueada para o DevRadar. Ative-a nas configurações do aparelho.',
  locationUnavailable: 'Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente',
  locationMissing: 'Defina sua localização antes de salvar.',
  openSettings: 'Abrir configurações',
};

/**
 * Who is signed in, as "Meu perfil" says it at every text size (spec 16 R9: above font scale 1.3
 * the map's header has no room for the username).
 * @param {string} login
 * @returns {string}
 */
export function signedInAsText(login) {
  return `Conectado como ${login}`;
}

export const LOCATION_SOURCE = {
  DEVICE: 'device',
  MAP: 'map',
  SAVED: 'saved',
};

const SOURCE_TEXT = {
  [LOCATION_SOURCE.DEVICE]: PROFILE_MESSAGES.sourceDevice,
  [LOCATION_SOURCE.MAP]: PROFILE_MESSAGES.sourceMap,
  [LOCATION_SOURCE.SAVED]: PROFILE_MESSAGES.sourceSaved,
};

/** @param {unknown} err @param {number} status @returns {boolean} */
export function hasStatus(err, status) {
  return Boolean(err && err.response && err.response.status === status);
}

/** @param {unknown} err @param {string} code @returns {boolean} */
function hasCode(err, code) {
  const data = err && err.response && err.response.data;
  return Boolean(data && typeof data === 'object' && data.code === code);
}

/**
 * True only for the backend's "you have no profile" answer: any other 404 (a proxy, a backend
 * without the route) is an error (R11, as the web's QA-AUTH5-1).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDevNotFound(err) {
  return hasStatus(err, 404) && hasCode(err, 'dev_not_found');
}

/**
 * @param {unknown} latitude
 * @param {unknown} longitude
 * @returns {boolean} both numbers within -90..90 and -180..180 (R8)
 */
export function isValidPosition(latitude, longitude) {
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;
}

/**
 * A stored dev's location (GeoJSON [longitude, latitude]); a profile without valid coordinates
 * counts as having no location (R8).
 * @param {{ location?: { coordinates?: unknown } }} dev
 * @returns {{ latitude: number, longitude: number } | null}
 */
export function locationOfDev(dev) {
  const coordinates = dev && dev.location && dev.location.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2) return null;
  const [longitude, latitude] = coordinates;
  return isValidPosition(latitude, longitude) ? { latitude, longitude } : null;
}

/**
 * A stored dev's techs, in stored order and as stored (R7: duplicates and over-cap entries are
 * kept). Entries that are not strings cannot be shown or sent, so they are left out.
 * @param {{ techs?: unknown }} dev
 * @returns {string[]}
 */
export function techsOfDev(dev) {
  return dev && Array.isArray(dev.techs) ? dev.techs.filter((tech) => typeof tech === 'string') : [];
}

/**
 * Whether the dev POST /devs answered holds what was sent. If not, the user already had a profile
 * (created elsewhere, or a lost answer) and POST answered it unchanged (AC-14). Compared as the
 * backend stores the input: techs split and trimmed, coordinates as numbers.
 * @param {object} dev
 * @param {{ techs: string, latitude: number, longitude: number }} sent
 * @returns {boolean}
 */
export function holdsSentValues(dev, sent) {
  const stored = techsOfDev(dev);
  const techs = splitTechs(sent.techs);
  const position = locationOfDev(dev);
  return stored.length === techs.length
    && stored.every((tech, index) => tech === techs[index])
    && Boolean(position)
    && position.latitude === sent.latitude
    && position.longitude === sent.longitude;
}

/**
 * A coordinate as the form shows it: plain decimals, never exponent notation, at most 6 places
 * (about 10 cm). The value sent is never rounded (R9).
 * @param {number} value
 * @returns {string}
 */
export function formatCoordinate(value) {
  const fixed = value.toFixed(6).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

/**
 * The selected location as the form shows it (profile-location-value).
 * @param {{ latitude: number, longitude: number, source: string }} location
 * @returns {string} e.g. "Sua posição atual: -23.5505, -46.6333"
 */
export function locationText(location) {
  return `${SOURCE_TEXT[location.source]}: ${formatCoordinate(location.latitude)}, ${formatCoordinate(location.longitude)}`;
}

export const PROFILE_LOAD = {
  REGISTERED: 'registered',
  NONE: 'none',
  FAILED: 'failed',
  AUTH_FAILED: 'authFailed',
};

/**
 * GET /devs/me (R11): 200 is registered, 404 `dev_not_found` is no profile, a 401 already ended
 * the session, anything else is unknown (network, timeout, 429, 500, another 404, a body that is
 * no dev).
 * @returns {Promise<{ status: string, dev?: object }>}
 */
export async function loadOwnProfile() {
  try {
    const response = await api.get('/devs/me');
    const dev = response.data;
    if (!dev || typeof dev !== 'object' || Array.isArray(dev)) {
      console.warn('Could not load your profile: unexpected answer');
      return { status: PROFILE_LOAD.FAILED };
    }
    return { status: PROFILE_LOAD.REGISTERED, dev };
  } catch (err) {
    if (hasStatus(err, 401)) return { status: PROFILE_LOAD.AUTH_FAILED };
    if (isDevNotFound(err)) return { status: PROFILE_LOAD.NONE };
    console.warn('Could not load your profile:', err.response ? err.response.status : err.message);
    return { status: PROFILE_LOAD.FAILED };
  }
}

export const WRITE_FAILURE = {
  AUTH: 'auth',
  GONE: 'gone',
  CONFLICT: 'conflict',
  MESSAGE: 'message',
};

/**
 * What a failed create, update or delete shows (the AC-23 table). Never the server's own text.
 * A delete answered 404 `dev_not_found` is GONE: the profile no longer exists, which is what the
 * delete asked for (AC-21); the caller shows it as a success.
 * @param {unknown} err - an axios error
 * @param {'create' | 'update' | 'delete'} action
 * @returns {{ kind: string, message: string | null }}
 */
export function writeFailure(err, action) {
  const failed = action === 'delete' ? PROFILE_MESSAGES.deleteFailed : PROFILE_MESSAGES.saveFailed;
  if (err && err.unexpectedAnswer) return { kind: WRITE_FAILURE.MESSAGE, message: failed };
  const response = err && err.response;
  if (!response) return { kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.unreachable };
  const { status } = response;
  if (status === 401) return { kind: WRITE_FAILURE.AUTH, message: null };
  // A delete sends no data, so a 400 is "anything else" for it.
  if (status === 400 && action !== 'delete') return { kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.invalid };
  if (action === 'update' && isDevNotFound(err)) return { kind: WRITE_FAILURE.GONE, message: PROFILE_MESSAGES.gone };
  if (action === 'delete' && isDevNotFound(err)) return { kind: WRITE_FAILURE.GONE, message: null };
  if (action === 'create' && status === 409 && hasCode(err, 'github_username_conflict')) {
    return { kind: WRITE_FAILURE.CONFLICT, message: PROFILE_MESSAGES.conflict };
  }
  // Any 429: the profile limiter answers `rate_limited`, and a proxy's 429 means the same to the user.
  if (status === 429) return { kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.rateLimited };
  if (isProfileBusy(err)) return { kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.busy };
  return { kind: WRITE_FAILURE.MESSAGE, message: failed };
}

/**
 * POST /devs (create) or PUT /devs/me (update) with exactly techs, latitude and longitude.
 * @param {'create' | 'update'} action
 * @param {{ techs: string, latitude: number, longitude: number }} body
 * @returns {Promise<object>} the stored dev
 */
export async function writeOwnProfile(action, body) {
  const { techs, latitude, longitude } = body;
  const payload = { techs, latitude, longitude };
  const response = action === 'create' ? await api.post('/devs', payload) : await api.put('/devs/me', payload);
  const dev = response.data;
  if (!dev || typeof dev !== 'object' || Array.isArray(dev)) {
    // A success that holds no dev (e.g. a proxy's page): shown as a failed save.
    throw Object.assign(new Error('The answer holds no profile'), { unexpectedAnswer: true });
  }
  return dev;
}

/**
 * DELETE /devs/me: a hard delete of the signed-in user's own profile. It sends no body. Only the
 * API's 204 is a delete: any other success (a proxy's or captive portal's page, an empty 200) is
 * shown as a failed delete, as a create or update without a dev is (QA-MP2-1).
 * @returns {Promise<void>}
 */
export async function deleteOwnProfile() {
  const response = await api.delete('/devs/me');
  if (response.status !== 204) {
    throw Object.assign(new Error(`The delete was answered ${response.status}, not 204`), { unexpectedAnswer: true });
  }
}
