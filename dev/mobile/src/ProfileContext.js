// What the signed-in screens share about "Meu perfil" (spec dev/docs/14-mobile-profile-spec.md):
//  - the map's region: the map screen (pages/Main.js) reports the region it shows, or null when it
//    has none, so "Meu perfil" can offer "Usar o centro do mapa" (R9);
//  - the profile state as "Meu perfil" last learned it from GET /devs/me or a write (R11): unknown,
//    none or registered. The no-profile banner and the map refresh (spec delivery 2) read it.
// Both reset when the session ends or changes (spec section 10): routes.js passes the signed-in
// user object, which SessionProvider replaces on every sign-in.
import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';

export const OWN_PROFILE = {
  UNKNOWN: 'unknown',
  NONE: 'none',
  REGISTERED: 'registered',
};

const UNKNOWN_PROFILE = { status: OWN_PROFILE.UNKNOWN, dev: null };

const noop = () => {};

// The map screen only reports, through its own context with a stable value: a region or profile
// change re-renders "Meu perfil", never the map screen.
const ReportMapRegionContext = createContext(noop);
// Without a provider (tests rendering a screen alone): no map region, profile unknown, reports
// ignored.
const ProfileStateContext = createContext({
  mapRegion: null,
  ownProfile: UNKNOWN_PROFILE,
  reportOwnProfile: noop,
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

  // A new session (or none) starts with nothing known. Adjusted while rendering, not in an effect,
  // so no screen of the new session ever sees the previous one's state (as dev/web/src/App.jsx).
  const [stateSession, setStateSession] = useState(session);
  if (stateSession !== session) {
    setStateSession(session);
    setMapRegion(null);
    setOwnProfile(UNKNOWN_PROFILE);
  }

  const reportMapRegion = useCallback((region) => {
    setMapRegion(centreOf(region));
  }, []);

  /** @param {object | null} dev - the user's own dev, or null when there is none */
  const reportOwnProfile = useCallback((dev) => {
    setOwnProfile(dev ? { status: OWN_PROFILE.REGISTERED, dev } : { status: OWN_PROFILE.NONE, dev: null });
  }, []);

  const value = useMemo(() => ({ mapRegion, ownProfile, reportOwnProfile }), [mapRegion, ownProfile, reportOwnProfile]);

  return (
    <ReportMapRegionContext.Provider value={reportMapRegion}>
      <ProfileStateContext.Provider value={value}>{children}</ProfileStateContext.Provider>
    </ReportMapRegionContext.Provider>
  );
}

/** @returns {(region: object | null) => void} stable: reports the map's region, or null */
export function useReportMapRegion() {
  return useContext(ReportMapRegionContext);
}

/**
 * @returns {{ mapRegion: { latitude: number, longitude: number } | null,
 *   ownProfile: { status: string, dev: object | null }, reportOwnProfile: (dev: object | null) => void }}
 */
export function useProfileState() {
  return useContext(ProfileStateContext);
}
