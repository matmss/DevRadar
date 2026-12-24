// src/ProfileContext.js: what the signed-in screens share about "Meu perfil" (spec
// dev/docs/14-mobile-profile-spec.md R9, R11, section 10): the map's region and the profile state,
// both reset when the session ends or changes.
import React, { useEffect } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

const {
  OWN_PROFILE,
  ProfileProvider,
  useProfileState,
  useReportMapRegion,
} = require('../../mobile/src/ProfileContext');

let shared;
let report;
let renders;
function Reader() {
  shared = useProfileState();
  return null;
}
function Reporter() {
  report = useReportMapRegion();
  renders += 1;
  return null;
}

const REGION = { latitude: -23.5, longitude: -46.6, latitudeDelta: 0.04, longitudeDelta: 0.04 };

async function render(session) {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(<ProfileProvider session={session}><Reader /><Reporter /></ProfileProvider>);
  });
  return renderer;
}

describe('ProfileContext', () => {
  beforeEach(() => { renders = 0; });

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
});
