// "Meu perfil" (spec dev/docs/14-mobile-profile-spec.md): register, edit or delete the signed-in
// user's own dev profile, its techs as chips and its location from the device or the map's centre.
//
// Only reachable signed in (routes.js, route "MyProfile"; "Profile" is the GitHub WebView). The
// profile state comes from GET /devs/me each time the screen opens (R11). Every request sends the
// session token; a 401 ends the session in SessionProvider (the api service's interceptor), which
// replaces this screen with the sign-in screen, so a 401 shows nothing here. Answers that arrive
// after that or after another session started are dropped (R13), and leaving discards the unsaved
// input. After leaving, a write's outcome still reaches ProfileContext (same session only), so the
// map's banner, entries and last search agree with the server (AC-27, AC-28, AC-30).
//
// Every outcome is reported to ProfileContext: what GET /devs/me found, a save (the map shows my
// saved values and refreshes its last search) and a delete (the map removes my entry, the banner
// comes back).
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { requestForegroundPermissionsAsync, getForegroundPermissionsAsync } from 'expo-location';
import { HeaderHeightContext } from '@react-navigation/elements';

import TechChips from '../components/TechChips';
import { useProfileState } from '../ProfileContext';
import { useSession } from '../SessionContext';
import { LOCATION_TIMEOUT_MS, currentPositionWithin } from '../services/location';
import {
  LOCATION_SOURCE,
  PROFILE_LOAD,
  PROFILE_MESSAGES,
  WRITE_FAILURE,
  deleteOwnProfile,
  holdsSentValues,
  isValidPosition,
  loadOwnProfile,
  locationOfDev,
  locationText,
  signedInAsText,
  techsOfDev,
  writeFailure,
  writeOwnProfile,
} from '../services/profile';
import { getToken } from '../services/session';
import { addTechs, removeTechAt, splitTechs, techsPayload, techsProblem } from '../services/techChips';
import { colors } from '../theme';

const LOAD = { LOADING: 'loading', FAILED: 'failed', READY: 'ready' };

// Create: POST /devs, "Salvar". Edit: PUT /devs/me, "Atualizar".
export const MODE = { CREATE: 'create', EDIT: 'edit' };

// As on the map screen: reading (busy), denied (the system can still ask), blocked (only the
// device settings can allow it), unavailable (no position in time, services off).
const LOCATION_STATUS = {
  LOCATING: 'locating',
  DENIED: 'denied',
  BLOCKED: 'blocked',
  UNAVAILABLE: 'unavailable',
};

const LOCATION_STATUS_MESSAGE = {
  [LOCATION_STATUS.LOCATING]: PROFILE_MESSAGES.locating,
  [LOCATION_STATUS.DENIED]: PROFILE_MESSAGES.locationDenied,
  [LOCATION_STATUS.BLOCKED]: PROFILE_MESSAGES.locationBlocked,
  [LOCATION_STATUS.UNAVAILABLE]: PROFILE_MESSAGES.locationUnavailable,
};

/**
 * Said once to a screen reader, after what it is saying (AC-34). Never moves the focus.
 * @param {string | null} message
 */
function announcePolitely(message) {
  if (message) AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
}

const BUTTON_STYLE = {
  primary: ['primaryButton', 'primaryButtonText'],
  secondary: ['secondaryButton', 'secondaryButtonText'],
  // Delete: outlined, and the confirmation's "Confirmar exclusão" filled, in the error red (as the
  // web's delete controls).
  dangerOutline: ['dangerOutlineButton', 'dangerOutlineButtonText'],
  danger: ['dangerButton', 'primaryButtonText'],
};

/**
 * A button of this screen: role, label = its text, disabled and busy states (AC-33, AC-36).
 * `buttonRef` gets the Pressable's host view (focus requests).
 */
function FormButton({
  testID, label, onPress, disabled = false, busy = false, secondary = false, variant, accessibilityHint, buttonRef,
}) {
  const [buttonStyle, textStyle] = BUTTON_STYLE[variant || (secondary ? 'secondary' : 'primary')];
  return (
    <Pressable
      ref={buttonRef}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles[buttonStyle],
        (pressed || disabled) && styles.dimmed,
      ]}
    >
      <Text style={styles[textStyle]}>{label}</Text>
    </Pressable>
  );
}

/**
 * A screen reader's focus to `node` (a host ref), never the keyboard (AC-40's rule for the
 * delete controls: focus is never lost to the top of the screen).
 */
function focusOn(node) {
  if (node) AccessibilityInfo.sendAccessibilityEvent(node, 'focus');
}

function MyProfile() {
  const { signOut, state: sessionState } = useSession();
  const {
    mapRegion, reportOwnProfile, reportProfileSaved, reportProfileDeleted, trackWrite, writesSettled, reportCount,
  } = useProfileState();

  const [load, setLoad] = useState(LOAD.LOADING);
  const [mode, setMode] = useState(MODE.CREATE);
  const [chips, setChips] = useState([]);
  const [techText, setTechText] = useState('');
  const [techsError, setTechsError] = useState(null);
  // { latitude, longitude, source } or null: what a save sends.
  const [location, setLocation] = useState(null);
  const [locationStatus, setLocationStatus] = useState(null);
  const [locationMissing, setLocationMissing] = useState(false);
  const [saving, setSaving] = useState(false);
  // The delete confirmation is open (AC-19), and the delete is in flight.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [conflict, setConflict] = useState(false);
  // The stack header's height above this screen (0 outside a navigator with a header).
  const headerHeight = useContext(HeaderHeightContext) ?? 0;

  // False once the screen is gone: late answers are dropped (R13).
  const mounted = useRef(true);
  // One profile write at a time (R12, AC-26): set before the first await, so a second tap in the
  // same frame is dropped too.
  const savingNow = useRef(false);
  const loadAttempt = useRef(0);
  const nextChipKey = useRef(0);
  // Bumped by every location choice (a device read starting, the map's centre, a save): a device
  // read only applies its answer while it is still the latest choice, so it never overwrites a
  // location chosen meanwhile (R10).
  const locationChoice = useRef(0);
  const readsInFlight = useRef(0);
  const positionTimers = useRef(new Set());
  // My profile as last loaded or saved: what a delete removes from the map (its _id, github_id
  // and login find my entry).
  const savedDev = useRef(null);
  const deleteButton = useRef(null);
  const cancelButton = useRef(null);
  const techField = useRef(null);
  // Where the screen-reader focus goes once the delete controls re-rendered, since the control
  // that had it is gone: 'cancel' (the confirmation opened: its safe choice), 'delete' (it
  // closed, AC-20, AC-22), 'field' (the profile was deleted: the registration starts there).
  const pendingFocus = useRef(null);

  useEffect(() => {
    mounted.current = true;
    const timers = positionTimers.current;
    return () => {
      mounted.current = false;
      timers.forEach((timer) => clearTimeout(timer.current));
      timers.clear();
    };
  }, []);

  /** @param {string[]} texts @returns {{ key: string, text: string }[]} new chips */
  const chipsFor = useCallback((texts) => texts.map((text) => {
    nextChipKey.current += 1;
    return { key: `chip-${nextChipKey.current}`, text };
  }), []);

  /** The saved values replace the form's (keeping the chips' identity when the texts match). */
  const showSaved = useCallback((dev) => {
    const texts = techsOfDev(dev);
    setChips((current) => (
      current.length === texts.length && current.every((chip, index) => chip.text === texts[index])
        ? current
        : chipsFor(texts)
    ));
    const saved = locationOfDev(dev);
    setLocation(saved ? { ...saved, source: LOCATION_SOURCE.SAVED } : null);
  }, [chipsFor]);

  // Reads the device position (R9, R10): `ask` (the registration form opening, a tap) may show the
  // system prompt; without it (back in the app) only the permission is read. The same accuracy and
  // 15 s limit as the map screen; a read that answers after its timeout still counts if no other
  // location was chosen since.
  // `force`: read even if an older read is still running (it was dropped by a newer choice).
  const readDevicePosition = useCallback(async ({ ask = true, force = false } = {}) => {
    if (!ask && !force && readsInFlight.current > 0) return;
    locationChoice.current += 1;
    const choice = locationChoice.current;
    const stillWanted = () => mounted.current && locationChoice.current === choice;
    readsInFlight.current += 1;
    const timer = { current: null };
    positionTimers.current.add(timer);
    setLocationMissing(false);
    if (ask) setLocationStatus(LOCATION_STATUS.LOCATING);

    const showPosition = ({ coords }) => {
      const { latitude, longitude } = coords;
      if (!isValidPosition(latitude, longitude)) {
        setLocationStatus(LOCATION_STATUS.UNAVAILABLE);
        return;
      }
      const selected = { latitude, longitude, source: LOCATION_SOURCE.DEVICE };
      setLocationStatus(null);
      // A location is selected now: "Defina sua localização antes de salvar." no longer applies
      // (QA-MP1-3; the read may have been in flight when Salvar was tapped).
      setLocationMissing(false);
      setLocation(selected);
      announcePolitely(locationText(selected));
    };

    try {
      const permission = ask ? await requestForegroundPermissionsAsync() : await getForegroundPermissionsAsync();
      if (!stillWanted()) return;
      if (!permission.granted) {
        setLocationStatus(permission.canAskAgain === false ? LOCATION_STATUS.BLOCKED : LOCATION_STATUS.DENIED);
        return;
      }
      setLocationStatus(LOCATION_STATUS.LOCATING);
      const position = await currentPositionWithin(LOCATION_TIMEOUT_MS, timer);
      if (stillWanted()) showPosition(position);
    } catch (err) {
      console.warn('Could not get the current location:', err.message);
      if (!stillWanted()) return;
      setLocationStatus(LOCATION_STATUS.UNAVAILABLE);
      if (err.lateRead) {
        err.lateRead
          .then((position) => {
            if (stillWanted()) showPosition(position);
          }, () => {})
          .catch((lateErr) => console.warn('Could not use the late location:', lateErr.message));
      }
    } finally {
      readsInFlight.current -= 1;
      clearTimeout(timer.current);
      positionTimers.current.delete(timer);
    }
  }, []);

  // GET /devs/me: edit form, registration form (which reads the device position at once), or an
  // error with a retry (R11, AC-4, AC-5).
  const loadProfile = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    loadAttempt.current += 1;
    const attempt = loadAttempt.current;
    setLoad(LOAD.LOADING);
    const stillWanted = () => mounted.current && loadAttempt.current === attempt && getToken() === token;
    let outcome;
    for (;;) {
      // A write sent by an earlier "Meu perfil" (left while it ran) settles first: its outcome is
      // newer than anything this read would say, and no form means no second write meanwhile (R12,
      // QA-MP2-2).
      // eslint-disable-next-line no-await-in-loop
      await writesSettled();
      if (!stillWanted()) return;
      const reportsBefore = reportCount();
      // eslint-disable-next-line no-await-in-loop
      outcome = await loadOwnProfile();
      if (!stillWanted()) return;
      // A write's outcome reported while this read was in flight is newer than its answer: again.
      if (reportCount() === reportsBefore) break;
    }
    if (outcome.status === PROFILE_LOAD.AUTH_FAILED) return;
    if (outcome.status === PROFILE_LOAD.FAILED) {
      setLoad(LOAD.FAILED);
      announcePolitely(PROFILE_MESSAGES.loadFailed);
      return;
    }
    const dev = outcome.status === PROFILE_LOAD.REGISTERED ? outcome.dev : null;
    savedDev.current = dev;
    reportOwnProfile(dev);
    setConfirmingDelete(false);
    setTechText('');
    setTechsError(null);
    setLocationMissing(false);
    setLocationStatus(null);
    if (dev) {
      // Edit: the saved values, and no permission prompt (AC-15).
      setMode(MODE.EDIT);
      setChips(chipsFor(techsOfDev(dev)));
      const saved = locationOfDev(dev);
      setLocation(saved ? { ...saved, source: LOCATION_SOURCE.SAVED } : null);
    } else {
      setMode(MODE.CREATE);
      setChips([]);
      setLocation(null);
      readDevicePosition({ ask: true });
    }
    setLoad(LOAD.READY);
  }, [chipsFor, readDevicePosition, reportOwnProfile, writesSettled, reportCount]);

  useEffect(() => {
    loadProfile();
  }, [loadProfile]);

  // Each new location message, once (AC-34).
  useEffect(() => {
    if (locationStatus) announcePolitely(LOCATION_STATUS_MESSAGE[locationStatus]);
  }, [locationStatus]);

  // While a permission message is shown, coming back to the app (from the settings) reads the
  // permission again, never as a prompt (AC-12, as the map screen does).
  const permissionMissing = locationStatus === LOCATION_STATUS.DENIED || locationStatus === LOCATION_STATUS.BLOCKED;
  useEffect(() => {
    if (!permissionMissing) return undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && mounted.current && !savingNow.current) readDevicePosition({ ask: false });
    });
    return () => subscription.remove();
  }, [permissionMissing, readDevicePosition]);

  async function openSettings() {
    try {
      await Linking.openSettings();
    } catch (err) {
      console.warn('Could not open the device settings:', err && err.message);
    }
  }

  function chooseMapCentre() {
    if (savingNow.current || !mapRegion) return;
    locationChoice.current += 1;
    const selected = { latitude: mapRegion.latitude, longitude: mapRegion.longitude, source: LOCATION_SOURCE.MAP };
    setLocationStatus(null);
    setLocationMissing(false);
    setLocation(selected);
    announcePolitely(locationText(selected));
  }

  function changeTechText(text) {
    setTechText(text);
    setTechsError(null);
  }

  /**
   * Adds the field's text as chips (R3, R4).
   * @returns {{ techs: string[], refused: boolean } | null} the chips' texts after the add, null
   *   when there was nothing to add
   */
  function addPendingText() {
    const texts = chips.map((chip) => chip.text);
    if (splitTechs(techText).length === 0) return null;
    const result = addTechs(texts, techText);
    setChips((current) => [...current, ...chipsFor(result.added)]);
    setTechText(result.remaining);
    setTechsError(result.error);
    announcePolitely(result.announcement);
    return { techs: result.techs, refused: result.refused };
  }

  function addTech() {
    if (savingNow.current) return;
    addPendingText();
  }

  function removeTech(index) {
    if (savingNow.current) return;
    const result = removeTechAt(chips.map((chip) => chip.text), index);
    if (result.removed === null) return;
    setChips((current) => current.filter((_, position) => position !== index));
    setTechsError(null);
    announcePolitely(result.announcement);
  }

  async function save() {
    if (savingNow.current || load !== LOAD.READY) return;
    setNotice(null);
    setError(null);
    setConflict(false);
    setConfirmingDelete(false);

    // Text not added yet is added first; a refused part sends nothing (R6, AC-T8).
    const pending = addPendingText();
    if (pending && pending.refused) return;
    const techs = pending ? pending.techs : chips.map((chip) => chip.text);

    const techsMessage = techsProblem(techs);
    if (techsMessage) setTechsError(techsMessage);
    setLocationMissing(!location);
    if (techsMessage || !location) {
      announcePolitely([techsMessage, location ? null : PROFILE_MESSAGES.locationMissing].filter(Boolean).join(' '));
      return;
    }

    const token = getToken();
    if (!token) return;
    const action = mode === MODE.EDIT ? 'update' : 'create';
    // The location shown is the one sent (R8: an edit that chose nothing resends the saved one): a
    // device read still running is dropped.
    const body = { techs: techsPayload(techs), latitude: location.latitude, longitude: location.longitude };
    locationChoice.current += 1;
    if (locationStatus === LOCATION_STATUS.LOCATING) setLocationStatus(null);
    savingNow.current = true;
    setSaving(true);
    // Settled once the outcome is reported: a "Meu perfil" opened meanwhile reads after it.
    let writeReported;
    trackWrite(new Promise((resolve) => { writeReported = resolve; }));

    let dev = null;
    let failure = null;
    try {
      dev = await writeOwnProfile(action, body);
    } catch (err) {
      failure = err;
    }
    // Signed out or signed in again meanwhile: not this session's answer.
    const sameSession = getToken() === token;
    const outcome = failure ? writeFailure(failure, action) : null;
    // Already registered (elsewhere, or an answer lost before): the stored profile is unchanged.
    const alreadyRegistered = !failure && action === 'create' && !holdsSentValues(dev, body);
    // What the map and the banner learn, also when the screen is gone by now.
    if (sameSession) {
      if (!failure) {
        savedDev.current = dev;
        if (alreadyRegistered) reportOwnProfile(dev);
        else reportProfileSaved(dev);
      } else if (outcome.kind === WRITE_FAILURE.GONE) {
        reportProfileDeleted(savedDev.current || ownIdentity());
        savedDev.current = null;
      }
    }
    writeReported();
    if (!mounted.current) return;
    savingNow.current = false;
    setSaving(false);
    if (!sameSession) return;

    if (failure) {
      const { kind, message } = outcome;
      // A 401 already ended the session.
      if (kind === WRITE_FAILURE.AUTH) return;
      console.warn('Could not save your profile:', failure.response ? failure.response.status : failure.message);
      if (kind === WRITE_FAILURE.GONE) {
        // Deleted elsewhere: registration, with the chips and the location kept (AC-18).
        setMode(MODE.CREATE);
      }
      setConflict(kind === WRITE_FAILURE.CONFLICT);
      setError(message);
      announcePolitely(message);
      return;
    }

    setMode(MODE.EDIT);
    if (alreadyRegistered) {
      // Already registered (elsewhere, or an answer lost before): the stored profile is unchanged,
      // and the input stays in the edit form, one tap from saving it (AC-14).
      setNotice(PROFILE_MESSAGES.alreadyRegistered);
      announcePolitely(PROFILE_MESSAGES.alreadyRegistered);
      return;
    }
    showSaved(dev);
    setTechsError(null);
    const saved = action === 'create' ? PROFILE_MESSAGES.created : PROFILE_MESSAGES.updated;
    setNotice(saved);
    announcePolitely(saved);
  }

  /** Who I am, for finding my entry on the map when my profile itself was never read. */
  function ownIdentity() {
    const user = sessionState && sessionState.user;
    return user ? { github_id: user.github_id, github_username: user.github_username } : null;
  }

  // "Excluir meu perfil" opens the in-screen confirmation; nothing is sent yet (AC-19).
  function askToDelete() {
    if (savingNow.current || mode !== MODE.EDIT) return;
    setNotice(null);
    setError(null);
    setConflict(false);
    pendingFocus.current = 'cancel';
    setConfirmingDelete(true);
    announcePolitely(PROFILE_MESSAGES.deleteConfirmation);
  }

  // "Cancelar": closed, nothing sent or changed (AC-20).
  function cancelDelete() {
    if (savingNow.current) return;
    pendingFocus.current = 'delete';
    setConfirmingDelete(false);
  }

  // "Confirmar exclusão": DELETE /devs/me (AC-21, AC-22). 204, or 404 dev_not_found (already gone,
  // e.g. an answer lost before, AC-25), is registration mode with nothing filled in; nothing is
  // registered again without a new "Salvar". Any other failure closes the confirmation and keeps
  // the profile on screen with the AC-23 message.
  async function confirmDelete() {
    if (savingNow.current || mode !== MODE.EDIT || load !== LOAD.READY) return;
    const token = getToken();
    if (!token) return;
    // A device read still running belongs to the profile being deleted: dropped.
    locationChoice.current += 1;
    if (locationStatus === LOCATION_STATUS.LOCATING) setLocationStatus(null);
    savingNow.current = true;
    setDeleting(true);
    setNotice(null);
    setError(null);
    let writeReported;
    trackWrite(new Promise((resolve) => { writeReported = resolve; }));

    let failure = null;
    try {
      await deleteOwnProfile();
    } catch (err) {
      failure = err;
    }
    const sameSession = getToken() === token;
    const outcome = failure ? writeFailure(failure, 'delete') : null;
    const gone = !failure || outcome.kind === WRITE_FAILURE.GONE;
    if (sameSession && gone) {
      reportProfileDeleted(savedDev.current || ownIdentity());
      savedDev.current = null;
    }
    writeReported();
    if (!mounted.current) return;
    savingNow.current = false;
    setDeleting(false);
    setConfirmingDelete(false);
    if (!sameSession) return;

    if (!gone) {
      // A 401 already ended the session.
      if (outcome.kind === WRITE_FAILURE.AUTH) return;
      console.warn('Could not delete your profile:', failure.response ? failure.response.status : failure.message);
      pendingFocus.current = 'delete';
      setError(outcome.message);
      announcePolitely(outcome.message);
      return;
    }

    setMode(MODE.CREATE);
    setChips([]);
    setTechText('');
    setTechsError(null);
    setLocation(null);
    setLocationMissing(false);
    setLocationStatus(null);
    setNotice(PROFILE_MESSAGES.deleted);
    announcePolitely(PROFILE_MESSAGES.deleted);
    // "Excluir meu perfil" is gone: the screen reader continues at the tech field.
    pendingFocus.current = 'field';
    // A new registration starts from the device position, read without a prompt (R10), also if a
    // read was still running when the delete was confirmed (it was dropped, QA-MP2-3).
    readDevicePosition({ ask: false, force: true });
  }

  // The focus the confirmation asked for, once its controls are on screen.
  useEffect(() => {
    const wanted = pendingFocus.current;
    if (wanted === 'cancel' && confirmingDelete) {
      pendingFocus.current = null;
      focusOn(cancelButton.current);
    } else if (wanted === 'delete' && !confirmingDelete) {
      pendingFocus.current = null;
      focusOn(deleteButton.current);
    } else if (wanted === 'field') {
      pendingFocus.current = null;
      focusOn(techField.current);
    }
  });

  // Who is signed in, at every text size and in full, in every state of the screen (spec 16 R9:
  // the map's header drops the username above font scale 1.3; QA-MS-3: also while loading and on
  // the load error). Uncapped and wrapping, like the rest of the form.
  const login = sessionState && sessionState.user && sessionState.user.github_username;
  const signedInAs = (centred = false) => (login ? (
    <Text testID="profile-signed-in-as" style={[styles.signedInAs, centred && styles.centredText]}>{signedInAsText(login)}</Text>
  ) : null);

  if (load === LOAD.LOADING) {
    return (
      <View testID="my-profile-screen" style={styles.centred}>
        {signedInAs(true)}
        <View
          testID="profile-loading"
          accessible
          accessibilityLabel={PROFILE_MESSAGES.loading}
          accessibilityState={{ busy: true }}
          style={styles.centred}
        >
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={styles.statusText}>{PROFILE_MESSAGES.loading}</Text>
        </View>
      </View>
    );
  }

  if (load === LOAD.FAILED) {
    return (
      <View testID="my-profile-screen" style={styles.centred}>
        {signedInAs(true)}
        <Text testID="profile-load-error" accessibilityRole="alert" style={styles.errorText}>
          {PROFILE_MESSAGES.loadFailed}
        </Text>
        <FormButton testID="profile-load-retry" label={PROFILE_MESSAGES.retry} onPress={loadProfile} />
      </View>
    );
  }

  const locating = locationStatus === LOCATION_STATUS.LOCATING;
  const statusMessage = locationStatus && !locating ? LOCATION_STATUS_MESSAGE[locationStatus] : null;
  const locationMessage = [statusMessage, locationMissing ? PROFILE_MESSAGES.locationMissing : null]
    .filter(Boolean)
    .join(' ');
  const saveLabel = saving ? PROFILE_MESSAGES.saving : (mode === MODE.EDIT ? PROFILE_MESSAGES.update : PROFILE_MESSAGES.save);
  // One profile write at a time: while saving or deleting, every control is disabled (R12).
  const busy = saving || deleting;

  return (
    // The form scrolls above the keyboard (AC-32). iOS: the ScrollView's own keyboard insets.
    // Android: the app is edge-to-edge, so adjustResize no longer shrinks the window for the
    // keyboard (QA-MP1-2); the KeyboardAvoidingView shrinks the ScrollView by the keyboard's height.
    // Its frame is relative to the screen, below the stack header, while the keyboard's top is in
    // window coordinates: the header's height is the offset between the two (QA-MP1-5).
    <KeyboardAvoidingView
      style={styles.keyboardArea}
      behavior={Platform.OS === 'android' ? 'height' : undefined}
      enabled={Platform.OS === 'android'}
      keyboardVerticalOffset={headerHeight}
    >
      <ScrollView
        testID="my-profile-screen"
        style={styles.screen}
        contentContainerStyle={styles.content}
        // One tap on a button works with the keyboard open.
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {signedInAs()}
        <TechChips
          chips={chips}
          text={techText}
          error={techsError}
          disabled={busy}
          onChangeText={changeTechText}
          onAdd={addTech}
          onRemove={removeTech}
          fieldRef={techField}
        />

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.label}>{PROFILE_MESSAGES.locationLabel}</Text>
          {location ? (
            <Text
              testID="profile-location-value"
              accessibilityLabel={`${PROFILE_MESSAGES.locationLabel}: ${locationText(location)}`}
              style={styles.locationValue}
            >
              {locationText(location)}
            </Text>
          ) : null}
          {locating ? (
            <View
              testID="profile-location-loading"
              accessible
              accessibilityLabel={PROFILE_MESSAGES.locating}
              accessibilityState={{ busy: true }}
              style={styles.locating}
            >
              <ActivityIndicator color={colors.primary} />
              <Text style={styles.locatingText}>{PROFILE_MESSAGES.locating}</Text>
            </View>
          ) : null}
          {locationMessage ? (
            <Text testID="profile-location-error" accessibilityRole="alert" style={styles.errorText}>{locationMessage}</Text>
          ) : null}
          {locationStatus === LOCATION_STATUS.BLOCKED ? (
            <FormButton
              testID="profile-open-settings"
              label={PROFILE_MESSAGES.openSettings}
              accessibilityHint="Abre as configurações do aparelho para permitir a localização"
              disabled={busy}
              onPress={openSettings}
            />
          ) : null}
          {statusMessage ? (
            <FormButton
              testID="profile-location-retry"
              label={PROFILE_MESSAGES.retry}
              secondary
              disabled={busy}
              onPress={() => readDevicePosition({ ask: true })}
            />
          ) : null}
          <FormButton
            testID="profile-location-device"
            label={PROFILE_MESSAGES.useDevice}
            secondary
            disabled={busy || locating}
            onPress={() => readDevicePosition({ ask: true })}
          />
          {mapRegion ? (
            <FormButton
              testID="profile-location-map"
              label={PROFILE_MESSAGES.useMapCentre}
              secondary
              disabled={busy}
              onPress={chooseMapCentre}
            />
          ) : null}
          <Text testID="profile-location-disclosure" style={styles.disclosure}>{PROFILE_MESSAGES.disclosure}</Text>
        </View>

        <FormButton testID="profile-save" label={saveLabel} disabled={busy} busy={saving} onPress={save} />
        {notice ? <Text testID="profile-notice" style={styles.notice}>{notice}</Text> : null}
        {error ? <Text testID="profile-error" accessibilityRole="alert" style={styles.errorText}>{error}</Text> : null}
        {conflict ? (
          <FormButton testID="profile-conflict-sign-out" label={PROFILE_MESSAGES.conflictSignOut} secondary onPress={signOut} />
        ) : null}

        {/* Edit mode only, after the save button (AC-15). The confirmation takes the button's
            place while open, as on the web (AC-19). */}
        {mode === MODE.EDIT && !confirmingDelete ? (
          <FormButton
            testID="profile-delete"
            label={PROFILE_MESSAGES.delete}
            variant="dangerOutline"
            disabled={busy}
            onPress={askToDelete}
            buttonRef={deleteButton}
          />
        ) : null}
        {mode === MODE.EDIT && confirmingDelete ? (
          <View testID="profile-delete-confirmation" style={styles.confirmation}>
            <Text style={styles.confirmationText}>{PROFILE_MESSAGES.deleteConfirmation}</Text>
            <FormButton
              testID="profile-delete-confirm"
              label={deleting ? PROFILE_MESSAGES.deleting : PROFILE_MESSAGES.confirmDelete}
              variant="danger"
              disabled={busy}
              busy={deleting}
              onPress={confirmDelete}
            />
            <FormButton
              testID="profile-delete-cancel"
              label={PROFILE_MESSAGES.cancelDelete}
              secondary
              disabled={busy}
              onPress={cancelDelete}
              buttonRef={cancelButton}
            />
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  keyboardArea: {
    flex: 1,
  },
  screen: {
    flex: 1,
    backgroundColor: '#F2F2F2',
  },
  content: {
    padding: 20,
    paddingBottom: 40,
  },
  centred: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 30,
  },
  signedInAs: {
    marginBottom: 16,
    fontSize: 16,
    color: '#333',
  },
  centredText: {
    textAlign: 'center',
  },
  statusText: {
    marginTop: 16,
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
  },
  section: {
    marginBottom: 24,
  },
  label: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 8,
  },
  locationValue: {
    fontSize: 16,
    color: '#333',
  },
  locating: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
  },
  locatingText: {
    marginLeft: 10,
    color: '#666',
    flexShrink: 1,
  },
  disclosure: {
    marginTop: 12,
    color: '#666',
  },
  errorText: {
    marginTop: 12,
    fontSize: 16,
    color: '#C0392B',
  },
  notice: {
    marginTop: 12,
    fontSize: 16,
    color: '#1E7E34',
  },
  primaryButton: {
    marginTop: 12,
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 24,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
    textAlign: 'center',
  },
  secondaryButton: {
    marginTop: 12,
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 24,
    borderWidth: 2,
    borderColor: colors.secondary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  secondaryButtonText: {
    color: colors.secondary,
    fontWeight: 'bold',
    fontSize: 16,
    textAlign: 'center',
  },
  dangerOutlineButton: {
    marginTop: 32,
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 24,
    borderWidth: 2,
    borderColor: '#C0392B',
    justifyContent: 'center',
    alignItems: 'center',
  },
  dangerOutlineButtonText: {
    color: '#C0392B',
    fontWeight: 'bold',
    fontSize: 16,
    textAlign: 'center',
  },
  dangerButton: {
    marginTop: 12,
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 24,
    backgroundColor: '#C0392B',
    justifyContent: 'center',
    alignItems: 'center',
  },
  confirmation: {
    marginTop: 32,
    padding: 16,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#C0392B',
    backgroundColor: '#FFF',
  },
  confirmationText: {
    fontSize: 16,
    color: '#333',
  },
  dimmed: {
    opacity: 0.6,
  },
});

export default MyProfile;
