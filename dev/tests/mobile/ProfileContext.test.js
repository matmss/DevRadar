// src/ProfileContext.js: what the signed-in screens share about "Meu perfil" (spec
// dev/docs/14-mobile-profile-spec.md R9, R11, AC-2, AC-3, AC-28 to AC-31, section 10): the map's
// region, the profile state (read once per session, then as "Meu perfil" reports it), the
// banner's dismissal and the last change, all reset when the session ends or changes.
import React, { useEffect } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

// No session token unless a test sets one: the provider then reads nothing.
jest.mock('../../mobile/src/services/session', () => ({ getToken: jest.fn(() => null) }));

const { getToken } = require('../../mobile/src/services/session');
const { default: api } = require('../../mobile/src/services/api');
const {
  OWN_PROFILE,
  PROFILE_CHANGE,
  ProfileProvider,
  useMapProfile,
  useProfileState,
  useReportMapRegion,
} = require('../../mobile/src/ProfileContext');

let shared;
let report;
let renders;
let map;
let mapRenders;
function Reader() {
  shared = useProfileState();
  return null;
}
// Plays the map screen: reads what it reads.
function MapReader() {
  map = useMapProfile();
  mapRenders += 1;
  return null;
}
function Reporter() {
  report = useReportMapRegion();
  renders += 1;
  return null;
}

const REGION = { latitude: -23.5, longitude: -46.6, latitudeDelta: 0.04, longitudeDelta: 0.04 };

const tree = (session) => <ProfileProvider session={session}><Reader /><Reporter /><MapReader /></ProfileProvider>;

async function render(session) {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(tree(session));
  });
  return renderer;
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

// GET /devs/me through the real api service: `meAnswer` gives [status, data] (or a promise of it).
let meAnswer;
let meRequests;
function installBackend() {
  api.defaults.adapter = async (config) => {
    meRequests.push(`${config.method.toUpperCase()} ${config.url} ${config.headers.Authorization}`);
    const [status, data] = await meAnswer();
    const response = { status, statusText: String(status), headers: {}, config, data };
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response });
    return response;
  };
}
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('ProfileContext', () => {
  let warn;
  beforeEach(() => {
    renders = 0;
    mapRenders = 0;
    getToken.mockReturnValue(null);
    meRequests = [];
    meAnswer = () => [404, { code: 'dev_not_found' }];
    installBackend();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('starts with no map region and an unknown profile', async () => {
    await render({ github_id: 1 });
    expect(shared.mapRegion).toBeNull();
    expect(shared.ownProfile).toEqual({ status: OWN_PROFILE.UNKNOWN, dev: null });
  });

  it('keeps the centre of the region the map reports, and null when it has none', async () => {
    await render({ github_id: 1 });
    await act(async () => report(REGION));
    expect(shared.mapRegion).toEqual({ latitude: -23.5, longitude: -46.6 });
    await act(async () => report(null));
    expect(shared.mapRegion).toBeNull();
  });

  it.each([
    ['no numbers', { latitude: '1', longitude: 2 }],
    ['NaN', { latitude: NaN, longitude: 2 }],
    ['out of range', { latitude: 95, longitude: 2 }],
    ['not an object', 'region'],
  ])('a region with %s counts as none', async (_, region) => {
    await render({ github_id: 1 });
    await act(async () => report(region));
    expect(shared.mapRegion).toBeNull();
  });

  it('a reported region re-renders the readers, never the reporter (the map screen)', async () => {
    await render({ github_id: 1 });
    const before = renders;
    await act(async () => report(REGION));
    await act(async () => shared.reportOwnProfile({ _id: 'me' }));
    expect(renders).toBe(before);
  });

  it('holds the profile state "Meu perfil" reports', async () => {
    await render({ github_id: 1 });
    const dev = { _id: 'me' };
    await act(async () => shared.reportOwnProfile(dev));
    expect(shared.ownProfile).toEqual({ status: OWN_PROFILE.REGISTERED, dev });
    await act(async () => shared.reportOwnProfile(null));
    expect(shared.ownProfile).toEqual({ status: OWN_PROFILE.NONE, dev: null });
  });

  it('a sign-out or another session starts over: no region, profile unknown', async () => {
    const first = { github_id: 1 };
    const renderer = await render(first);
    await act(async () => report(REGION));
    await act(async () => shared.reportOwnProfile({ _id: 'me' }));

    await act(async () => renderer.update(<ProfileProvider session={null}><Reader /><Reporter /></ProfileProvider>));
    expect(shared.mapRegion).toBeNull();
    expect(shared.ownProfile.status).toBe(OWN_PROFILE.UNKNOWN);

    await act(async () => report(REGION));
    await act(async () => shared.reportOwnProfile({ _id: 'me' }));
    // A new sign-in of the same account is a new session too (SessionProvider sends a new object).
    await act(async () => renderer.update(<ProfileProvider session={{ github_id: 1 }}><Reader /><Reporter /></ProfileProvider>));
    expect(shared.mapRegion).toBeNull();
    expect(shared.ownProfile.status).toBe(OWN_PROFILE.UNKNOWN);
  });

  it('the same session object keeps the state across re-renders', async () => {
    const session = { github_id: 1 };
    const renderer = await render(session);
    await act(async () => shared.reportOwnProfile({ _id: 'me' }));
    await act(async () => renderer.update(<ProfileProvider session={session}><Reader /><Reporter /></ProfileProvider>));
    expect(shared.ownProfile.status).toBe(OWN_PROFILE.REGISTERED);
  });

  it('without a provider: no region, unknown profile, reports ignored', async () => {
    function Alone() {
      const state = useProfileState();
      const reportRegion = useReportMapRegion();
      useEffect(() => {
        reportRegion(REGION);
        state.reportOwnProfile({ _id: 'me' });
      }, [reportRegion, state]);
      shared = state;
      return null;
    }
    await act(async () => { TestRenderer.create(<Alone />); });
    expect(shared.mapRegion).toBeNull();
    expect(shared.ownProfile.status).toBe(OWN_PROFILE.UNKNOWN);
  });

  describe('the session\'s profile state, for the banner (R11, AC-2, AC-3)', () => {
    it.each([
      ['200', () => [200, { _id: 'me', github_id: 1 }], OWN_PROFILE.REGISTERED, false],
      ['404 dev_not_found', () => [404, { code: 'dev_not_found' }], OWN_PROFILE.NONE, true],
      ['500', () => [500, { code: 'internal_error' }], OWN_PROFILE.UNKNOWN, false],
      ['429', () => [429, { code: 'rate_limited' }], OWN_PROFILE.UNKNOWN, false],
      ['another 404', () => [404, { code: 'not_found' }], OWN_PROFILE.UNKNOWN, false],
      ['401', () => [401, { code: 'token_expired' }], OWN_PROFILE.UNKNOWN, false],
    ])('reads GET /devs/me once when the session starts: %s', async (_, answer, status, banner) => {
      getToken.mockReturnValue('token-1');
      meAnswer = answer;
      const renderer = await render({ github_id: 1 });
      await flush();
      expect(meRequests).toEqual(['GET /devs/me Bearer token-1']);
      expect(shared.ownProfile.status).toBe(status);
      expect(map.bannerVisible).toBe(banner);
      // Re-renders of the same session read nothing more.
      await act(async () => renderer.update(tree(renderer.root.findByType(ProfileProvider).props.session)));
      await flush();
      expect(meRequests).toHaveLength(1);
    });

    it('reads nothing signed out or without a token', async () => {
      await render(null);
      await flush();
      await render({ github_id: 1 });
      await flush();
      expect(meRequests).toEqual([]);
      expect(map.bannerVisible).toBe(false);
    });

    it('an answer that comes after "Meu perfil" reported a newer state is dropped', async () => {
      getToken.mockReturnValue('token-1');
      const pending = deferred();
      meAnswer = () => pending.promise;
      await render({ github_id: 1 });
      await act(async () => shared.reportProfileSaved({ _id: 'me' }));
      pending.resolve([404, { code: 'dev_not_found' }]);
      await flush();
      expect(shared.ownProfile.status).toBe(OWN_PROFILE.REGISTERED);
      expect(map.bannerVisible).toBe(false);
    });

    it('an answer for a session that ended, or for another token, is dropped', async () => {
      getToken.mockReturnValue('token-1');
      const pending = deferred();
      meAnswer = () => pending.promise;
      const renderer = await render({ github_id: 1 });
      await act(async () => renderer.update(tree(null)));
      pending.resolve([404, { code: 'dev_not_found' }]);
      await flush();
      expect(shared.ownProfile.status).toBe(OWN_PROFILE.UNKNOWN);

      const second = deferred();
      meAnswer = () => second.promise;
      await act(async () => renderer.update(tree({ github_id: 1 })));
      getToken.mockReturnValue('token-2');
      second.resolve([404, { code: 'dev_not_found' }]);
      await flush();
      expect(shared.ownProfile.status).toBe(OWN_PROFILE.UNKNOWN);
      expect(map.bannerVisible).toBe(false);
    });
  });

  describe('the banner (AC-2)', () => {
    it('shows only while I have no profile, and "Agora não" hides it for the session', async () => {
      await render({ github_id: 1 });
      expect(map.bannerVisible).toBe(false);
      await act(async () => shared.reportOwnProfile(null));
      expect(map.bannerVisible).toBe(true);
      await act(async () => shared.reportOwnProfile({ _id: 'me' }));
      expect(map.bannerVisible).toBe(false);
      await act(async () => shared.reportProfileDeleted({ _id: 'me' }));
      expect(map.bannerVisible).toBe(true);
      await act(async () => map.dismissBanner());
      expect(map.bannerVisible).toBe(false);
      // Hidden until the next launch or sign-in, even after another change.
      await act(async () => shared.reportProfileSaved({ _id: 'me' }));
      await act(async () => shared.reportProfileDeleted({ _id: 'me' }));
      expect(map.bannerVisible).toBe(false);
    });

    it('a new sign-in (a new session object) shows it again', async () => {
      const renderer = await render({ github_id: 1 });
      await act(async () => shared.reportOwnProfile(null));
      await act(async () => map.dismissBanner());
      await act(async () => renderer.update(tree(null)));
      expect(map.bannerVisible).toBe(false);
      await act(async () => renderer.update(tree({ github_id: 1 })));
      await act(async () => shared.reportOwnProfile(null));
      expect(map.bannerVisible).toBe(true);
    });
  });

  describe('the last change, for the map (AC-28, AC-30)', () => {
    it('a save is "saved" with the stored dev; a delete is "deleted" with the deleted one', async () => {
      await render({ github_id: 1 });
      expect(map.profileChange).toBeNull();
      const saved = { _id: 'me', techs: ['Go'] };
      await act(async () => shared.reportProfileSaved(saved));
      expect(map.profileChange).toEqual({ kind: PROFILE_CHANGE.SAVED, dev: saved });
      expect(shared.ownProfile).toEqual({ status: OWN_PROFILE.REGISTERED, dev: saved });
      const first = map.profileChange;
      // Each change is a new object, even with the same values.
      await act(async () => shared.reportProfileSaved(saved));
      expect(map.profileChange).not.toBe(first);
      await act(async () => shared.reportProfileDeleted(saved));
      expect(map.profileChange).toEqual({ kind: PROFILE_CHANGE.DELETED, dev: saved });
      expect(shared.ownProfile).toEqual({ status: OWN_PROFILE.NONE, dev: null });
      await act(async () => shared.reportProfileDeleted(undefined));
      expect(map.profileChange).toEqual({ kind: PROFILE_CHANGE.DELETED, dev: null });
    });

    it('a read is no change', async () => {
      await render({ github_id: 1 });
      await act(async () => shared.reportOwnProfile({ _id: 'me' }));
      await act(async () => shared.reportOwnProfile(null));
      expect(map.profileChange).toBeNull();
    });

    it('resets with the session', async () => {
      const renderer = await render({ github_id: 1 });
      await act(async () => shared.reportProfileSaved({ _id: 'me' }));
      await act(async () => renderer.update(tree({ github_id: 1 })));
      expect(map.profileChange).toBeNull();
    });

    it('the map screen is not re-rendered by its own region reports', async () => {
      await render({ github_id: 1 });
      const before = mapRenders;
      await act(async () => report(REGION));
      await act(async () => report({ ...REGION, latitude: -23.6 }));
      expect(mapRenders).toBe(before);
    });
  });

  describe('writes in flight (QA-MP2-2, R12 across screens)', () => {
    it('writesSettled waits for every tracked write, also one tracked while waiting', async () => {
      await render({ github_id: 1 });
      const first = deferred();
      const second = deferred();
      shared.trackWrite(first.promise);
      let settled = false;
      const waiting = shared.writesSettled().then(() => { settled = true; });
      shared.trackWrite(second.promise);
      await act(async () => first.resolve());
      expect(settled).toBe(false);
      await act(async () => second.resolve());
      await waiting;
      expect(settled).toBe(true);
    });

    it('a rejected write settles too; none in flight resolves at once', async () => {
      await render({ github_id: 1 });
      await expect(shared.writesSettled()).resolves.toBeUndefined();
      shared.trackWrite(Promise.reject(new Error('x')));
      await expect(shared.writesSettled()).resolves.toBeUndefined();
    });

    it('reportCount counts the reports of "Meu perfil"', async () => {
      await render({ github_id: 1 });
      const before = shared.reportCount();
      await act(async () => shared.reportOwnProfile(null));
      await act(async () => shared.reportProfileSaved({ _id: 'me' }));
      await act(async () => shared.reportProfileDeleted(null));
      expect(shared.reportCount()).toBe(before + 3);
    });

    it('a new session waits for none of the old session\'s writes', async () => {
      const renderer = await render({ github_id: 1 });
      shared.trackWrite(new Promise(() => {}));
      await act(async () => renderer.update(tree({ github_id: 1 })));
      await expect(shared.writesSettled()).resolves.toBeUndefined();
    });
  });

  it('a screen mounted in the same commit as a new session does not wait for the old session\'s writes', async () => {
    const renderer = await render({ github_id: 1 });
    shared.trackWrite(new Promise(() => {}));
    let waited = null;
    function NewScreen() {
      const { writesSettled } = useProfileState();
      React.useEffect(() => {
        writesSettled().then(() => { waited = 'settled'; });
      }, [writesSettled]);
      return null;
    }
    await act(async () => {
      renderer.update(<ProfileProvider session={{ github_id: 2 }}><Reader /><NewScreen /></ProfileProvider>);
    });
    await act(async () => { await Promise.resolve(); });
    expect(waited).toBe('settled');
  });

  it('without a provider the map reads no banner and no change', async () => {
    function AloneMap() {
      map = useMapProfile();
      return null;
    }
    await act(async () => { TestRenderer.create(<AloneMap />); });
    expect(map.bannerVisible).toBe(false);
    expect(map.profileChange).toBeNull();
    expect(() => map.dismissBanner()).not.toThrow();
  });
});
