// src/services/profile.js: GET /devs/me, POST /devs, PUT /devs/me and DELETE /devs/me for "Meu
// perfil", and what each answer means (spec dev/docs/14-mobile-profile-spec.md R1, R2, R8, R11,
// R14, AC-14, AC-21 to AC-23).
// The real api instance (its interceptors run); only its HTTP adapter is replaced.
jest.mock('../../../mobile/src/services/session', () => ({ getToken: jest.fn(() => 'token-1') }));

const { default: api, setUnauthorizedHandler } = require('../../../mobile/src/services/api');
const {
  PROFILE_LOAD,
  PROFILE_MESSAGES,
  WRITE_FAILURE,
  deleteOwnProfile,
  formatCoordinate,
  holdsSentValues,
  isDevNotFound,
  isValidPosition,
  loadOwnProfile,
  locationOfDev,
  locationText,
  techsOfDev,
  writeFailure,
  writeOwnProfile,
} = require('../../../mobile/src/services/profile');

/** An axios-like error answered with `status` and `data`. */
const httpError = (status, data, headers = {}) => Object.assign(new Error(`status ${status}`), {
  response: { status, data, headers },
});
const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });
const timeoutError = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });

const DEV = {
  _id: 'abc',
  github_id: 1,
  github_username: 'octocat',
  techs: ['ReactJS', 'Node.js'],
  location: { type: 'Point', coordinates: [-46.6333, -23.5505] },
};

let requests;
let answer;
beforeEach(() => {
  requests = [];
  answer = () => [200, DEV];
  api.defaults.adapter = async (config) => {
    requests.push(config);
    const [status, data] = answer(config);
    if (status === 0) throw Object.assign(networkError(), { config });
    const response = { status, data, headers: {}, config, statusText: String(status) };
    if (status >= 400) throw Object.assign(new Error(`status ${status}`), { config, response });
    return response;
  };
});
afterEach(() => setUnauthorizedHandler(null));

describe('profile service', () => {
  let warn;
  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn.mockRestore());

  describe('loadOwnProfile (R11)', () => {
    it('200 is registered, with the dev', async () => {
      await expect(loadOwnProfile()).resolves.toEqual({ status: PROFILE_LOAD.REGISTERED, dev: DEV });
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('get');
      expect(requests[0].url).toBe('/devs/me');
      expect(requests[0].headers.Authorization).toBe('Bearer token-1');
    });

    it('404 dev_not_found is "no profile"', async () => {
      answer = () => [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];
      await expect(loadOwnProfile()).resolves.toEqual({ status: PROFILE_LOAD.NONE });
    });

    it.each([
      ['a 404 without dev_not_found', () => [404, { error: 'Not found', code: 'not_found' }]],
      ['a 404 with no body', () => [404, '']],
      ['429', () => [429, { code: 'rate_limited' }]],
      ['500', () => [500, { code: 'internal_error' }]],
      ['503 profile_busy', () => [503, { code: 'profile_busy' }]],
      ['no answer', () => [0]],
      ['a 200 that holds no dev', () => [200, '<html>proxy</html>']],
      ['a 200 with a list', () => [200, [DEV]]],
    ])('%s is unknown (an error with retry), logged without the body', async (_, reply) => {
      answer = reply;
      await expect(loadOwnProfile()).resolves.toEqual({ status: PROFILE_LOAD.FAILED });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('token-1');
    });

    it('a timeout is unknown', async () => {
      api.defaults.adapter = async () => { throw timeoutError(); };
      await expect(loadOwnProfile()).resolves.toEqual({ status: PROFILE_LOAD.FAILED });
    });

    it('401 goes to the session handler, and the screen shows nothing for it', async () => {
      const handler = jest.fn();
      setUnauthorizedHandler(handler);
      answer = () => [401, { code: 'token_expired' }];
      await expect(loadOwnProfile()).resolves.toEqual({ status: PROFILE_LOAD.AUTH_FAILED });
      expect(handler).toHaveBeenCalledWith('token_expired', 'token-1');
    });
  });

  describe('writeOwnProfile (R1, R2)', () => {
    it('create is POST /devs with exactly techs, latitude and longitude, as numbers', async () => {
      const dev = await writeOwnProfile('create', {
        techs: 'ReactJS,Node.js', latitude: -23.5505, longitude: -46.6333, github_username: 'someone-else', name: 'x',
      });
      expect(dev).toEqual(DEV);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('post');
      expect(requests[0].url).toBe('/devs');
      expect(JSON.parse(requests[0].data)).toEqual({ techs: 'ReactJS,Node.js', latitude: -23.5505, longitude: -46.6333 });
      expect(requests[0].headers.Authorization).toBe('Bearer token-1');
    });

    it('update is PUT /devs/me with the same three fields', async () => {
      await writeOwnProfile('update', { techs: 'Go', latitude: 1.5, longitude: -2.25 });
      expect(requests[0].method).toBe('put');
      expect(requests[0].url).toBe('/devs/me');
      expect(JSON.parse(requests[0].data)).toEqual({ techs: 'Go', latitude: 1.5, longitude: -2.25 });
    });

    it('a success that holds no dev is a failed save', async () => {
      answer = () => [200, ''];
      const err = await writeOwnProfile('update', { techs: 'Go', latitude: 0, longitude: 0 }).catch((e) => e);
      expect(writeFailure(err, 'update')).toEqual({ kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.saveFailed });
    });
  });

  describe('writeFailure: the AC-23 table for create and update (R14: never the server text)', () => {
    const englishBody = { error: 'Invalid request', code: 'whatever', details: ['techs is required (comma-separated string)'] };

    it.each([
      ['create', 401, { code: 'token_expired' }, { kind: WRITE_FAILURE.AUTH, message: null }],
      ['update', 401, {}, { kind: WRITE_FAILURE.AUTH, message: null }],
      ['create', 400, englishBody, { kind: WRITE_FAILURE.MESSAGE, message: 'O servidor recusou os dados. Revise as techs e a localização.' }],
      ['update', 400, englishBody, { kind: WRITE_FAILURE.MESSAGE, message: 'O servidor recusou os dados. Revise as techs e a localização.' }],
      ['update', 404, { code: 'dev_not_found' }, { kind: WRITE_FAILURE.GONE, message: 'Seu perfil não existe mais, cadastre-se novamente' }],
      ['update', 404, { code: 'not_found' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['create', 404, { code: 'dev_not_found' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['create', 409, { code: 'github_username_conflict', error: 'Another DevRadar profile uses this GitHub login' },
        { kind: WRITE_FAILURE.CONFLICT, message: 'O DevRadar associa este login do GitHub a outra conta. Saia e entre novamente.' }],
      ['create', 409, { code: 'other' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['update', 429, { code: 'rate_limited' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Muitas alterações em pouco tempo, tente novamente em alguns minutos.' }],
      ['create', 429, '', { kind: WRITE_FAILURE.MESSAGE, message: 'Muitas alterações em pouco tempo, tente novamente em alguns minutos.' }],
      ['create', 503, { code: 'profile_busy' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Perfil ocupado, tente novamente.' }],
      ['update', 503, { code: 'profile_busy' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Perfil ocupado, tente novamente.' }],
      ['update', 503, { code: 'not_ready' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['create', 500, { error: 'Internal Server Error', code: 'internal_error' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['update', 502, '<html>Bad gateway</html>', { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
      ['update', 418, null, { kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível salvar o perfil, tente novamente.' }],
    ])('%s answered %i %j', (action, status, body, expected) => {
      const failure = writeFailure(httpError(status, body), action);
      expect(failure).toEqual(expected);
      if (failure.message) {
        expect(failure.message).not.toContain('Invalid request');
        expect(failure.message).not.toContain('comma-separated');
      }
    });

    it.each([
      ['no response', networkError()],
      ['a timeout', timeoutError()],
    ])('%s: "Não foi possível falar com o servidor, verifique sua conexão e tente novamente."', (_, err) => {
      expect(writeFailure(err, 'create')).toEqual({
        kind: WRITE_FAILURE.MESSAGE,
        message: 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.',
      });
      expect(writeFailure(err, 'update').message).toBe(PROFILE_MESSAGES.unreachable);
    });
  });

  describe('writeFailure: the AC-23 table for delete (AC-21, AC-22)', () => {
    const DELETE_FAILED = 'Não foi possível excluir o perfil, tente novamente.';

    it.each([
      [401, { code: 'token_invalid' }, { kind: WRITE_FAILURE.AUTH, message: null }],
      // Already gone is what the delete asked for: shown as AC-21, with no message of its own.
      [404, { code: 'dev_not_found', error: 'Developer not found' }, { kind: WRITE_FAILURE.GONE, message: null }],
      [404, { code: 'not_found' }, { kind: WRITE_FAILURE.MESSAGE, message: DELETE_FAILED }],
      [429, { code: 'rate_limited' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Muitas alterações em pouco tempo, tente novamente em alguns minutos.' }],
      [503, { code: 'profile_busy' }, { kind: WRITE_FAILURE.MESSAGE, message: 'Perfil ocupado, tente novamente.' }],
      [503, { code: 'not_ready' }, { kind: WRITE_FAILURE.MESSAGE, message: DELETE_FAILED }],
      [500, { error: 'Internal Server Error', code: 'internal_error' }, { kind: WRITE_FAILURE.MESSAGE, message: DELETE_FAILED }],
      // A delete sends no data: a 400 is "anything else", never "revise as techs".
      [400, { error: 'Invalid request' }, { kind: WRITE_FAILURE.MESSAGE, message: DELETE_FAILED }],
      // The conflict is a create-only answer.
      [409, { code: 'github_username_conflict' }, { kind: WRITE_FAILURE.MESSAGE, message: DELETE_FAILED }],
    ])('delete answered %i %j', (status, body, expected) => {
      expect(writeFailure(httpError(status, body), 'delete')).toEqual(expected);
    });

    it.each([
      ['no response', networkError()],
      ['a timeout', timeoutError()],
    ])('%s: the no-response message', (_, err) => {
      expect(writeFailure(err, 'delete')).toEqual({ kind: WRITE_FAILURE.MESSAGE, message: PROFILE_MESSAGES.unreachable });
    });
  });

  describe('deleteOwnProfile', () => {
    it('sends DELETE /devs/me with the session token and no body', async () => {
      answer = () => [204, ''];
      await expect(deleteOwnProfile()).resolves.toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'delete', url: '/devs/me' });
      expect(requests[0].headers.Authorization).toBe('Bearer token-1');
      expect(requests[0].data).toBeUndefined();
    });

    it.each([
      ['a 200 page (a proxy or captive portal)', () => [200, '<html>Wi-Fi</html>']],
      ['an empty 200', () => [200, '']],
      ['a 202', () => [202, {}]],
    ])('QA-MP2-1: only 204 is a delete: %s is the AC-22 error', async (_, reply) => {
      answer = reply;
      const err = await deleteOwnProfile().catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(writeFailure(err, 'delete')).toEqual({ kind: WRITE_FAILURE.MESSAGE, message: 'Não foi possível excluir o perfil, tente novamente.' });
    });

    it('rejects with the answer on a failure', async () => {
      answer = () => [404, { code: 'dev_not_found' }];
      const err = await deleteOwnProfile().catch((e) => e);
      expect(isDevNotFound(err)).toBe(true);
    });
  });

  describe('isDevNotFound', () => {
    it('only a 404 with code dev_not_found', () => {
      expect(isDevNotFound(httpError(404, { code: 'dev_not_found' }))).toBe(true);
      expect(isDevNotFound(httpError(404, { code: 'not_found' }))).toBe(false);
      expect(isDevNotFound(httpError(404, 'dev_not_found'))).toBe(false);
      expect(isDevNotFound(httpError(400, { code: 'dev_not_found' }))).toBe(false);
      expect(isDevNotFound(networkError())).toBe(false);
      expect(isDevNotFound(null)).toBe(false);
    });
  });

  describe('stored values (R7, R8)', () => {
    it('locationOfDev reads GeoJSON [longitude, latitude]', () => {
      expect(locationOfDev(DEV)).toEqual({ latitude: -23.5505, longitude: -46.6333 });
    });

    it.each([
      ['no location', {}],
      ['no coordinates', { location: { type: 'Point' } }],
      ['one coordinate', { location: { coordinates: [1] } }],
      ['strings', { location: { coordinates: ['-46.6', '-23.5'] } }],
      ['NaN', { location: { coordinates: [NaN, 1] } }],
      ['latitude out of range', { location: { coordinates: [0, 91] } }],
      ['longitude out of range', { location: { coordinates: [-181, 0] } }],
    ])('a profile with %s has no location', (_, dev) => {
      expect(locationOfDev(dev)).toBeNull();
    });

    it('isValidPosition takes the edges', () => {
      expect(isValidPosition(90, 180)).toBe(true);
      expect(isValidPosition(-90, -180)).toBe(true);
      expect(isValidPosition(90.0001, 0)).toBe(false);
      expect(isValidPosition(0, Infinity)).toBe(false);
      expect(isValidPosition('1', 1)).toBe(false);
    });

    it('techsOfDev keeps the stored order, duplicates and over-cap entries', () => {
      const techs = ['Go', 'Go', 'x'.repeat(60), ...Array.from({ length: 31 }, (_, i) => `t${i}`)];
      expect(techsOfDev({ techs })).toEqual(techs);
      expect(techsOfDev({ techs: ['Go', 3, null, 'Rust'] })).toEqual(['Go', 'Rust']);
      expect(techsOfDev({})).toEqual([]);
      expect(techsOfDev(null)).toEqual([]);
    });
  });

  describe('holdsSentValues (AC-14)', () => {
    const sent = { techs: 'ReactJS,Node.js', latitude: -23.5505, longitude: -46.6333 };

    it('the same techs in order and the same coordinates: what was sent', () => {
      expect(holdsSentValues(DEV, sent)).toBe(true);
    });

    it.each([
      ['other techs', { ...DEV, techs: ['Go'] }],
      ['the techs in another order', { ...DEV, techs: ['Node.js', 'ReactJS'] }],
      ['another case', { ...DEV, techs: ['reactjs', 'Node.js'] }],
      ['another latitude', { ...DEV, location: { coordinates: [-46.6333, -23.55] } }],
      ['another longitude', { ...DEV, location: { coordinates: [-46.6, -23.5505] } }],
      ['no location', { ...DEV, location: null }],
    ])('%s: an existing profile', (_, dev) => {
      expect(holdsSentValues(dev, sent)).toBe(false);
    });
  });

  describe('how the location is shown', () => {
    it('plain decimals, never exponent notation, at most 6 places', () => {
      expect(formatCoordinate(-23.5505)).toBe('-23.5505');
      expect(formatCoordinate(10)).toBe('10');
      expect(formatCoordinate(0.0000001)).toBe('0');
      expect(formatCoordinate(-0.0000001)).toBe('0');
      expect(formatCoordinate(1.23456789)).toBe('1.234568');
      expect(formatCoordinate(-180)).toBe('-180');
    });

    it('names the source, then the coordinates (section 8)', () => {
      expect(locationText({ latitude: -23.5505, longitude: -46.6333, source: 'device' })).toBe('Sua posição atual: -23.5505, -46.6333');
      expect(locationText({ latitude: 1, longitude: 2, source: 'map' })).toBe('Centro do mapa: 1, 2');
      expect(locationText({ latitude: 1, longitude: 2, source: 'saved' })).toBe('Localização salva: 1, 2');
    });
  });
});
