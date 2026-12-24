// What the signed-in screens share about "Meu perfil" (spec dev/docs/14-mobile-profile-spec.md):
//  - the map's region: the map screen (pages/Main.js) reports the region it shows, or null when it
//    has none, so "Meu perfil" can offer "Usar o centro do mapa" (R9);
//  - the profile state (R11): unknown, none or registered. Read once per session here, from
//    GET /devs/me when the session starts, then as "Meu perfil" learns it (each time it opens, and
//    after every write). The map's no-profile banner shows only for "none" (AC-2, AC-3);
//  - the banner's "Agora não": hidden until the next app launch or sign-in (AC-2);
//  - the last change "Meu perfil" made (a save or a delete), which the map applies to its entries
//    and its last search (AC-28 to AC-31);
//  - the profile writes in flight, whichever "Meu perfil" screen sent them: a screen opened while
//    one runs reads GET /devs/me only once it settled, and shows no form until then, so the screen,
//    the banner and the map agree and there is one write at a time across screens (R12, QA-MP2-2).
// All of it resets when the session ends or changes (spec section 10): routes.js passes the
// signed-in user object, which SessionProvider replaces on every sign-in.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { PROFILE_LOAD, loadOwnProfile } from './services/profile';
import { getToken } from './services/session';

export const OWN_PROFILE = {
  UNKNOWN: 'unknown',
  NONE: 'none',
  REGISTERED: 'registered',
};

// What a profile change was: "saved" (create or update stored my values), "deleted" (my profile
// no longer exists: deleted here, or found gone by an update).
export const PROFILE_CHANGE = {
  SAVED: 'saved',
  DELETED: 'deleted',
};

const UNKNOWN_PROFILE = { status: OWN_PROFILE.UNKNOWN, dev: null };
const NO_PROFILE = { status: OWN_PROFILE.NONE, dev: null };
const registered = (dev) => ({ status: OWN_PROFILE.REGISTERED, dev });

const noop = () => {};

// The map screen reports through its own context with a stable value: a region change re-renders
// "Meu perfil", never the map screen.
const ReportMapRegionContext = createContext(noop);
// Without a provider (tests rendering a screen alone): no map region, profile unknown, reports
// ignored.
const ProfileStateContext = createContext({
  mapRegion: null,
  ownProfile: UNKNOWN_PROFILE,
  reportOwnProfile: noop,
  reportProfileSaved: noop,
  reportProfileDeleted: noop,
  trackWrite: noop,
  writesSettled: () => Promise.resolve(),
  reportCount: () => 0,
});
// What the map screen reads: no map region in it, so the map's own region reports never
// re-render it through this context. Without a provider: no banner, no change.
const MapProfileContext = createContext({
  bannerVisible: false,
  dismissBanner: noop,
  profileChange: null,
});

/**
 * @param {unknown} region
 * @returns {{ latitude: number, longitude: number } | null} a usable map centre, or null
 */
function centreOf(region) {
  if (!region || typeof region !== 'object') return null;
  const { latitude, longitude } = region;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}

/**
 * @param {{ session: object | null, children: React.ReactNode }} props - `session`: the signed-in
 *   user (any new object is a new session), null when signed out
 */
export function ProfileProvider({ session, children }) {
  const [mapRegion, setMapRegion] = useState(null);
  const [ownProfile, setOwnProfile] = useState(UNKNOWN_PROFILE);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  // { kind, dev }, a new object per change (its identity is the change), or null.
  const [profileChange, setProfileChange] = useState(null);
  // Counts the reports from "Meu perfil": the session's first GET /devs/me only applies its answer
  // if nothing was reported meanwhile, so it never overwrites a newer state (e.g. a profile just
  // created).
  const reports = useRef(0);
  // The profile writes in flight (promises), for this session.
  const writes = useRef(new Set());

  // A new session (or none) starts with nothing known. Adjusted while rendering, not in an effect,
  // so no screen of the new session ever sees the previous one's state (as dev/web/src/App.jsx).
  const [stateSession, setStateSession] = useState(session);
  if (stateSession !== session) {
    setStateSession(session);
    setMapRegion(null);
    setOwnProfile(UNKNOWN_PROFILE);
    setBannerDismissed(false);
    setProfileChange(null);
    // Here, not in the effect below: that runs after the children's effects, so a "Meu perfil"
    // mounted in the same commit would wait once for the old session's writes.
    writes.current = new Set();
  }

  // The session's profile state, for the banner (R11): 200 registered, 404 dev_not_found none,
  // anything else stays unknown (no banner; "Meu perfil" says why and retries). A 401 ends the
  // session in SessionProvider. An answer for another session, or after a report, is dropped.
  useEffect(() => {
    if (!session) return undefined;
    const token = getToken();
    if (!token) return undefined;
    let current = true;
    const reportsAtStart = reports.current;
    loadOwnProfile().then((outcome) => {
      if (!current || getToken() !== token || reports.current !== reportsAtStart) return;
      if (outcome.status === PROFILE_LOAD.REGISTERED) setOwnProfile(registered(outcome.dev));
      else if (outcome.status === PROFILE_LOAD.NONE) setOwnProfile(NO_PROFILE);
    });
    return () => { current = false; };
  }, [session]);

  const reportMapRegion = useCallback((region) => {
    setMapRegion(centreOf(region));
  }, []);

  /** What "Meu perfil" read (GET /devs/me), or a write that changed nothing stored (AC-14). */
  const reportOwnProfile = useCallback((dev) => {
    reports.current += 1;
    setOwnProfile(dev ? registered(dev) : NO_PROFILE);
  }, []);

  /** A create or update stored `dev` (the server's answer). */
  const reportProfileSaved = useCallback((dev) => {
    reports.current += 1;
    setOwnProfile(registered(dev));
    setProfileChange({ kind: PROFILE_CHANGE.SAVED, dev });
  }, []);

  /**
   * My profile no longer exists. `dev`: the one that was deleted, as last loaded or saved (its
   * _id, github_id and github_username find its entry on the map), or null if unknown.
   */
  const reportProfileDeleted = useCallback((dev) => {
    reports.current += 1;
    setOwnProfile(NO_PROFILE);
    setProfileChange({ kind: PROFILE_CHANGE.DELETED, dev: dev || null });
  }, []);

  const dismissBanner = useCallback(() => setBannerDismissed(true), []);

  /** A profile write was sent: `promise` settles when its outcome has been reported. */
  const trackWrite = useCallback((promise) => {
    const set = writes.current;
    const settled = Promise.resolve(promise).then(() => {}, () => {});
    set.add(settled);
    settled.then(() => set.delete(settled));
  }, []);

  /** @returns {Promise<void>} once every profile write in flight has settled */
  const writesSettled = useCallback(async () => {
    while (writes.current.size > 0) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([...writes.current]);
    }
  }, []);

  /** @returns {number} how many reports "Meu perfil" made so far: a read compares it to drop stale answers */
  const reportCount = useCallback(() => reports.current, []);

  const value = useMemo(
    () => ({
      mapRegion, ownProfile, reportOwnProfile, reportProfileSaved, reportProfileDeleted, trackWrite, writesSettled, reportCount,
    }),
    [mapRegion, ownProfile, reportOwnProfile, reportProfileSaved, reportProfileDeleted, trackWrite, writesSettled, reportCount],
  );
  const bannerVisible = ownProfile.status === OWN_PROFILE.NONE && !bannerDismissed;
  const mapValue = useMemo(
    () => ({ bannerVisible, dismissBanner, profileChange }),
    [bannerVisible, dismissBanner, profileChange],
  );

  return (
    <ReportMapRegionContext.Provider value={reportMapRegion}>
      <ProfileStateContext.Provider value={value}>
        <MapProfileContext.Provider value={mapValue}>{children}</MapProfileContext.Provider>
      </ProfileStateContext.Provider>
    </ReportMapRegionContext.Provider>
  );
}

/** @returns {(region: object | null) => void} stable: reports the map's region, or null */
export function useReportMapRegion() {
  return useContext(ReportMapRegionContext);
}

/**
 * For "Meu perfil".
 * @returns {{ mapRegion: { latitude: number, longitude: number } | null,
 *   ownProfile: { status: string, dev: object | null },
 *   reportOwnProfile: (dev: object | null) => void,
 *   reportProfileSaved: (dev: object) => void,
 *   reportProfileDeleted: (dev: object | null) => void,
 *   trackWrite: (promise: Promise<unknown>) => void,
 *   writesSettled: () => Promise<void>,
 *   reportCount: () => number }}
 */
export function useProfileState() {
  return useContext(ProfileStateContext);
}

/**
 * For the map screen.
 * @returns {{ bannerVisible: boolean, dismissBanner: () => void,
 *   profileChange: { kind: string, dev: object | null } | null }}
 */
export function useMapProfile() {
  return useContext(MapProfileContext);
}
