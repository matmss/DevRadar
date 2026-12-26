import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Keyboard,
  Linking,
  StyleSheet,
  Image,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
} from 'react-native';
import MapView, { Marker, Callout } from 'react-native-maps';
import {
  requestForegroundPermissionsAsync,
  getForegroundPermissionsAsync,
} from 'expo-location';
import { MaterialIcons } from '@expo/vector-icons';

import api from '../services/api';
import { LOCATION_TIMEOUT_MS, currentPositionWithin } from '../services/location';
import { PROFILE_CHANGE, useMapProfile, useReportMapRegion } from '../ProfileContext';
import {
  connect,
  disconnect,
  subscribeToNewDevs,
  subscribeToDevUpdates,
  subscribeToDevDeletions,
} from '../services/socket';
import { upsertDev, replaceDev, removeDev } from '../services/devList';
import { githubLoginOf } from '../services/githubLogin';
import { NEARBY_MESSAGES, resultCountMessage, sortNearestFirst } from '../services/nearbyList';
import NearbyList from '../components/NearbyList';
import ProfileBanner from '../components/ProfileBanner';
import { getToken } from '../services/session';
import { MESSAGES, requestFailureMessage } from '../services/authErrors';
import { splitTechs } from '../services/techChips';
import { CONTROL_TEXT_CAP, bannerMaxHeight, textScaleKey } from '../services/textScale';
import { colors } from '../theme';

// Why there is no map yet. LOCATING: asking for the permission or reading the position (a busy
// state, no buttons). DENIED: the system can still ask ("Tentar novamente" asks). BLOCKED: it will
// not ask any more, the user has to allow it in the device settings. UNAVAILABLE: no position
// (services off, no fix in time, the permission request itself failed).
const LOCATION_STATUS = {
  LOCATING: 'locating',
  DENIED: 'denied',
  BLOCKED: 'blocked',
  UNAVAILABLE: 'unavailable',
};

const LOCATION_STATUS_MESSAGE = {
  [LOCATION_STATUS.LOCATING]: MESSAGES.locating,
  [LOCATION_STATUS.DENIED]: MESSAGES.locationDenied,
  [LOCATION_STATUS.BLOCKED]: MESSAGES.locationBlocked,
  [LOCATION_STATUS.UNAVAILABLE]: MESSAGES.locationUnavailable,
};

// The position timeout and accuracy live in services/location.js since spec 14 ("Meu perfil" reads
// the position with the same rules); still exported from here for existing importers.
export { LOCATION_TIMEOUT_MS, LOCATION_ACCURACY } from '../services/location';

/**
 * Says `message` to a screen reader without cutting off what it is saying (iOS queues it; Android
 * has one kind of announcement). Never moves the focus.
 * @param {string} message
 */
function announcePolitely(message) {
  AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
}

// Only reachable signed in (routes.js). /search and the socket both send the session token; an
// auth failure from either ends the session in SessionProvider, which replaces this screen with
// the sign-in screen (and unmounting closes the socket below).
function Main({ navigation }) {
  const [devs, setDevs] = useState([]);
  const [currentRegion, setCurrentRegion] = useState(null);
  const [techs, setTechs] = useState('');
  const [searchError, setSearchError] = useState(null);
  // One of LOCATION_STATUS while there is no map (the first check starts at once), null once the
  // map is shown.
  const [locationStatus, setLocationStatus] = useState(LOCATION_STATUS.LOCATING);
  // False once the screen is gone (sign-out, session ended): late async results are dropped.
  const mounted = useRef(true);
  // True while a location check runs: a second one (a return to the foreground) is dropped
  // instead of asking twice. Released when the check ends, also by the position timeout.
  const checkingLocation = useRef(false);
  const positionTimer = useRef(null);
  // Counts the location checks that started. A timed-out read's late answer is used only while
  // no newer check has started: the status is then still the "unavailable" its timeout set (only
  // checks change it, and a return to the app does not check while it is "unavailable").
  const locationCheck = useRef(0);
  // The list view ("Ver lista", spec dev/docs/12-nearby-list-spec.md): the same `devs`, nearest
  // first from where the last search looked. The map stays mounted under the list, so its region
  // and markers are untouched while the list is shown (spec section 9, D1).
  const [listVisible, setListVisible] = useState(false);
  const [searchCentre, setSearchCentre] = useState(null);
  const listCentre = searchCentre || currentRegion;
  const listedDevs = useMemo(
    () => (listVisible ? sortNearestFirst(devs, listCentre) : devs),
    [listVisible, devs, listCentre],
  );
  const openProfile = useCallback((login) => {
    navigation.navigate('Profile', { github_username: login });
  }, [navigation]);
  // The last search that answered, { latitude, longitude, techs, token }: what a change in "Meu
  // perfil" refreshes (spec 14 AC-28), with the same centre and techs, whatever the map and the
  // search field show now.
  const lastSearch = useRef(null);
  // While a silent refresh runs: { changes }, every change made to `devs` meanwhile (live pushes,
  // my own delete), applied again on top of its answer so that none is lost or undone.
  const refreshing = useRef(null);
  // My own profile changes, in order ({ kind, apply }, `apply` a current list -> next list
  // function): a search that was in flight when one happened applies it to its answer, which the
  // server may have read before the change (QA-MP2-4), and after a save among them runs the silent
  // refresh once, since only the server knows whether I still match it (QA-MP2-5). Only these, not
  // live pushes: those belong to the subscription the search replaces.
  const ownChanges = useRef([]);
  // Counts search attempts ("Buscar" or the search key, valid or not). Only the latest attempt
  // shows and announces its outcome: an older search answering late (e.g. failing after an empty
  // attempt said "Digite pelo menos uma tech...") never replaces the newer attempt's message
  // (QA-MS-2).
  const searchAttempt = useRef(0);
  // The attempt whose results are on screen (0: none yet). A search's answer applies only if no
  // newer attempt's answer was applied already: an older search answering late never replaces a
  // newer one's results, subscription or last search (QA-MS-4). Empty attempts apply nothing, so
  // a valid search still in flight after one keeps its results (silently, as above).
  const appliedAttempt = useRef(0);
  // The map screen's height below the header, as laid out: the no-profile banner takes at most 40%
  // of it (spec 16 R4). Until the first layout, the window's height (a little more).
  // fontScale: the capped pieces (toggle, search error, banner) mount again when it changes, or iOS
  // keeps their old boxes, clipped (spec 16 R10, QA-MS-6). Never the map, the search field or this
  // screen's state.
  const { height: windowHeight, fontScale } = useWindowDimensions();
  // One key per piece (QA-MS-7): the toggle and the map's search error are siblings.
  const capKey = (name) => textScaleKey(name, fontScale);
  const [screenHeight, setScreenHeight] = useState(null);
  const onScreenLayout = useCallback((event) => {
    const { height } = event.nativeEvent.layout;
    if (Number.isFinite(height) && height > 0) setScreenHeight(height);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(positionTimer.current);
    };
  }, []);

  // "Meu perfil" offers "Usar o centro do mapa" only while the map has a region (spec 14 R9): it
  // reads the region this screen shows (null before the map and after this screen is gone).
  const reportMapRegion = useReportMapRegion();
  useEffect(() => {
    reportMapRegion(currentRegion);
  }, [reportMapRegion, currentRegion]);
  useEffect(() => () => reportMapRegion(null), [reportMapRegion]);

  // Location can fail (services off, no fix, permission denied): say so instead of a blank screen
  // or an unhandled rejection, and let the user try again. `ask: true` (first check, "Tentar
  // novamente") shows the busy state at once and may show the system prompt. `ask: false` (back
  // in the app) only reads the permission, never a prompt, and keeps the current message on screen
  // until the permission reads granted. While the position is read the screen is busy, without
  // buttons, for at most LOCATION_TIMEOUT_MS.
  const loadInitialPosition = useCallback(async ({ ask = true } = {}) => {
    if (checkingLocation.current) return;
    checkingLocation.current = true;
    locationCheck.current += 1;
    const check = locationCheck.current;
    const showPosition = ({ coords }) => {
      const { latitude, longitude } = coords;
      setLocationStatus(null);
      setCurrentRegion({
        latitude,
        longitude,
        latitudeDelta: 0.04,
        longitudeDelta: 0.04,
      });
    };
    if (ask) setLocationStatus(LOCATION_STATUS.LOCATING);
    try {
      const permission = ask
        ? await requestForegroundPermissionsAsync()
        : await getForegroundPermissionsAsync();
      if (!mounted.current) return;
      if (!permission.granted) {
        // canAskAgain false: the system shows no prompt any more (iOS after the first denial,
        // Android after "don't ask again" or the second denial), only the settings can allow it.
        setLocationStatus(permission.canAskAgain === false ? LOCATION_STATUS.BLOCKED : LOCATION_STATUS.DENIED);
        return;
      }

      // Allowed: never "allow it" any more while the position is read.
      setLocationStatus(LOCATION_STATUS.LOCATING);
      const position = await currentPositionWithin(LOCATION_TIMEOUT_MS, positionTimer);
      if (mounted.current) showPosition(position);
    } catch (err) {
      console.warn('Could not get the current location:', err.message);
      if (!mounted.current) return;
      setLocationStatus(LOCATION_STATUS.UNAVAILABLE);
      // Timed out: the read may still answer (e.g. after the user took longer than the timeout to
      // accept Android's "turn on location" dialog). Show that position, unless the screen is gone
      // or a newer check ("Tentar novamente") started; a late failure stays silent.
      if (err.lateRead) {
        err.lateRead
          .then((position) => {
            if (mounted.current && locationCheck.current === check) showPosition(position);
          }, () => {})
          .catch((lateErr) => console.warn('Could not use the late location:', lateErr.message));
      }
    } finally {
      checkingLocation.current = false;
    }
  }, []);

  useEffect(() => {
    loadInitialPosition();
  }, [loadInitialPosition]);

  // Screen readers: say each new location message. accessibilityRole="alert" alone is not
  // announced on Android (and the busy state has no alert).
  useEffect(() => {
    if (locationStatus) AccessibilityInfo.announceForAccessibility(LOCATION_STATUS_MESSAGE[locationStatus]);
  }, [locationStatus]);

  // While the screen says the permission is missing, coming back to the app (typically from the
  // settings) checks it again. Only a read, never a prompt: the system dialog itself takes the app
  // out of 'active' and back on both platforms, so asking here would ask again and again.
  const permissionMissing = locationStatus === LOCATION_STATUS.DENIED || locationStatus === LOCATION_STATUS.BLOCKED;
  useEffect(() => {
    if (!permissionMissing) return undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && mounted.current) loadInitialPosition({ ask: false });
    });
    return () => subscription.remove();
  }, [permissionMissing, loadInitialPosition]);

  async function openSettings() {
    try {
      await Linking.openSettings();
    } catch (err) {
      console.warn('Could not open the device settings:', err && err.message);
    }
  }

  /** Changes `devs` with `change` (current list -> next list); kept for a refresh in flight. */
  const changeDevs = useCallback((change) => {
    setDevs(change);
    if (refreshing.current) refreshing.current.changes.push(change);
  }, []);

  // One listener per event for the screen's lifetime (it used to add another on every change of
  // `devs`). Live pushes change the markers without a new search: a new or updated dev replaces
  // its marker in place (or is added), a deleted dev's marker is removed (services/devList.js).
  useEffect(() => {
    const unsubscribers = [
      subscribeToNewDevs(dev => changeDevs(current => upsertDev(current, dev))),
      subscribeToDevUpdates(dev => changeDevs(current => upsertDev(current, dev))),
      subscribeToDevDeletions(dev => changeDevs(current => removeDev(current, dev))),
    ];
    return () => unsubscribers.forEach(unsubscribe => unsubscribe());
  }, [changeDevs]);

  // After a save in "Meu perfil": the last search again, silently (spec 14 AC-28, AC-29, AC-31).
  // Same centre and techs, so the live subscription stays as it is (not reopened); no region or
  // search text change, no result count announced, no error shown: a failure keeps the results
  // (a 401 still ends the session, in SessionProvider). Its answer replaces the results only if no
  // newer refresh started and no other search answered meanwhile.
  const refreshLastSearch = useCallback(async () => {
    const search = lastSearch.current;
    if (!search || getToken() !== search.token) return;
    const pending = { changes: [] };
    refreshing.current = pending;
    let response;
    try {
      response = await api.get('/search', {
        params: { latitude: search.latitude, longitude: search.longitude, techs: search.techs },
      });
    } catch (err) {
      if (refreshing.current === pending) refreshing.current = null;
      if (mounted.current && !(err.response && err.response.status === 401)) {
        console.warn('Could not refresh the search:', err.response ? err.response.status : err.message);
      }
      return;
    }
    const latest = refreshing.current === pending;
    if (latest) refreshing.current = null;
    if (!latest || !mounted.current || getToken() !== search.token || lastSearch.current !== search) return;
    const found = response.data && response.data.devs;
    if (!Array.isArray(found)) return;
    setDevs(pending.changes.reduce((list, change) => change(list), found));
  }, []);

  // What "Meu perfil" changed (ProfileContext), while this screen stays mounted under it: a save
  // shows my saved values on my entry, if I have one, then refreshes the last search (I appear or
  // drop out as I match it); a delete removes my entry at once, even if no live event comes
  // (spec 14 AC-30). Changes made before this screen mounted are not this screen's.
  const { bannerVisible, dismissBanner, profileChange } = useMapProfile();
  const handledChange = useRef(profileChange);
  useEffect(() => {
    if (!profileChange || handledChange.current === profileChange) return;
    handledChange.current = profileChange;
    const { kind, dev } = profileChange;
    let apply = current => current;
    if (dev) {
      apply = kind === PROFILE_CHANGE.DELETED
        ? current => removeDev(current, dev)
        : current => replaceDev(current, dev);
    }
    ownChanges.current.push({ kind, apply });
    if (dev) changeDevs(apply);
    if (kind === PROFILE_CHANGE.SAVED) refreshLastSearch();
  }, [profileChange, changeDevs, refreshLastSearch]);

  const openMyProfile = useCallback(() => {
    navigation.navigate('MyProfile');
  }, [navigation]);

  // Leaving the map (sign-out, session ended) closes the live subscription.
  useEffect(() => () => disconnect(), []);

  // "Buscar" (search-button) and the keyboard's search key do the same (spec 16 R16 to R19): the
  // keyboard closes at once, whatever the search does next. A field with no tech in it (split as
  // the backend splits it: on commas, trimmed, empty parts dropped) sends nothing and says what to
  // do; the results, the search centre, the last search and the live subscription stay as they are.
  // The search key passes the field's own text (onSubmitEditing's nativeEvent.text), the button
  // the state's.
  function submitSearch(event) {
    Keyboard.dismiss();
    const submitted = event && event.nativeEvent && typeof event.nativeEvent.text === 'string'
      ? event.nativeEvent.text
      : techs;
    searchAttempt.current += 1;
    const attempt = searchAttempt.current;
    if (splitTechs(submitted).length === 0) {
      setSearchError(MESSAGES.searchNeedsTech);
      // Once per attempt, also when the same message is already on screen.
      announcePolitely(MESSAGES.searchNeedsTech);
      return;
    }
    loadDevs(submitted, attempt);
  }

  async function loadDevs(searchedTechs, attempt) {
    const latestAttempt = () => searchAttempt.current === attempt;
    const { latitude, longitude } = currentRegion;
    // The session this search belongs to. The socket is opened with the same token, and only if
    // it is still the session in use when the answer arrives (QA-AUTH4-1).
    const token = getToken();
    if (!token) return;
    setSearchError(null);
    const ownChangesBefore = ownChanges.current.length;

    let response;
    try {
      response = await api.get('/search', {
        params: {
          latitude,
          longitude,
          techs: searchedTechs,
        }
      });
    } catch (err) {
      // A 401 already ended the session (SessionProvider shows the sign-in screen).
      if (mounted.current && !(err.response && err.response.status === 401)) {
        console.warn('Search failed:', err.response ? err.response.status : err.message);
        // A newer attempt's message (or its clean slate) stays.
        if (!latestAttempt()) return;
        const failure = requestFailureMessage(err, MESSAGES.searchFailed);
        setSearchError(failure);
        // accessibilityRole="alert" alone is not spoken (QA-N17-3).
        announcePolitely(failure);
      }
      return;
    }

    // Signed out (or signed in again) while the search was in flight: this screen is gone or
    // belongs to another session, so neither show the result nor open a subscription.
    if (!mounted.current || getToken() !== token) return;
    // A newer search already answered: its results stay (QA-MS-4).
    if (attempt < appliedAttempt.current) return;
    appliedAttempt.current = attempt;

    const found = response.data.devs;
    // My own changes made while it ran: my deleted entry never comes back (spec 14 AC-30).
    const missed = ownChanges.current.slice(ownChangesBefore);
    setDevs(Array.isArray(found) ? missed.reduce((list, change) => change.apply(list), found) : found);
    setSearchCentre({ latitude, longitude });
    lastSearch.current = { latitude, longitude, techs: searchedTechs, token };
    // Only for the latest attempt: after a newer one, what it said stays the last word.
    if (latestAttempt()) announcePolitely(resultCountMessage(Array.isArray(found) ? found.length : 0));
    connect(latitude, longitude, searchedTechs, token);
    // A save it missed may make me match it or not any more (AC-28): ask again, silently. Never
    // for deletes only: their answer could only bring my entry back.
    if (missed.some(change => change.kind === PROFILE_CHANGE.SAVED)) refreshLastSearch();
  }

  function handleRegionChanged(region) {
    setCurrentRegion(region);
  }

  function toggleList() {
    const showList = !listVisible;
    setListVisible(showList);
    announcePolitely(showList ? NEARBY_MESSAGES.listShown : NEARBY_MESSAGES.mapShown);
  }

  // The locating view, the location error view and the map screen's root are Views at the same
  // tree position: without their own keys React would reuse one native view for the next, and
  // Android kept the locating view's accessibility state on it, so the error was read as "busy"
  // (spec 17 R1, R2). Each key is constant, so a re-render in the same state keeps its view.
  if(!currentRegion) {
    if (!locationStatus) return null;
    if (locationStatus === LOCATION_STATUS.LOCATING) {
      return (
        <View
          key="location-loading"
          testID="location-loading"
          accessible
          accessibilityLabel={MESSAGES.locating}
          accessibilityState={{ busy: true }}
          style={styles.locationError}
        >
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={styles.locatingText}>{MESSAGES.locating}</Text>
        </View>
      );
    }
    const blocked = locationStatus === LOCATION_STATUS.BLOCKED;
    return (
      <View key="location-error" testID="location-error" style={styles.locationError}>
        <Text accessibilityRole="alert" style={styles.locationErrorText}>{LOCATION_STATUS_MESSAGE[locationStatus]}</Text>
        {blocked ? (
          <TouchableOpacity
            testID="open-settings"
            accessibilityRole="button"
            accessibilityLabel="Abrir configurações"
            accessibilityHint="Abre as configurações do aparelho para permitir a localização"
            onPress={openSettings}
            style={styles.retryButton}
          >
            <Text style={styles.retryButtonText}>Abrir configurações</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity
          testID="location-retry-button"
          accessibilityRole="button"
          accessibilityLabel="Tentar novamente"
          onPress={() => loadInitialPosition()}
          style={blocked ? styles.secondaryButton : styles.retryButton}
        >
          <Text style={blocked ? styles.secondaryButtonText : styles.retryButtonText}>Tentar novamente</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return(
    <View key="map-screen" style={styles.screen} onLayout={onScreenLayout}>
      {/* The map, its overlays and the list fill what the no-profile banner leaves (spec 14 AC-2):
          the banner sits below them, never over the search form, the toggle, the search error or
          the list rows. */}
      <View style={styles.mapArea}>
      {/* Hidden from screen readers while the list covers it (it stays mounted, spec D1).
          collapsable={false}: with only its default props (map view) Fabric would flatten this
          View away, so every toggle would move the native map to another native parent, which
          react-native-maps handles as a detach and re-attach (QA-N17-1). */}
      <View
        style={styles.map}
        collapsable={false}
        importantForAccessibility={listVisible ? 'no-hide-descendants' : 'auto'}
        accessibilityElementsHidden={listVisible}
      >
      <MapView testID="map-view" onRegionChangeComplete={handleRegionChanged} initialRegion={currentRegion} style={styles.map}>
        {devs.map(dev => {
          // A displaced dev (its login now belongs to another GitHub account, auth slice 6) has no
          // GitHub profile to open until its owner signs in again.
          const githubLogin = githubLoginOf(dev);
          return (
        <Marker testID={`marker-${dev._id}`} key={dev._id} coordinate={{ latitude: dev.location.coordinates[1], longitude: dev.location.coordinates[0] }}>
          {/* On iOS with the new architecture the Marker's own testID stays on a React view that
              is not in the window (MapKit shows the marker's children in its annotation view), so
              E2E tests find a marker by its avatar (BUG-018). */}
          <Image testID={`avatar-${dev._id}`} style={styles.avatar} source={{ uri:dev.avatar_url }} />

          <Callout testID={`callout-${dev._id}`} onPress={() =>{
            if (githubLogin) navigation.navigate('Profile', { github_username: githubLogin });
          }}>
            <View style={styles.callout}>
              <Text testID="callout-name" style={styles.devName}>{dev.name || 'Dev sem nome'}</Text>
        <Text testID="callout-bio" style={styles.devBio}>{dev.bio}</Text>
        <Text testID="callout-techs" style={styles.devTechs}>{dev.techs.join(', ')}</Text>
              {!githubLogin && <Text testID="callout-no-profile" style={styles.devBio}>Perfil do GitHub indisponível</Text>}
            </View>
          </Callout>
        </Marker>
          );
        })}
      </MapView>
      </View>
      {/* The list view's background: covers the map (and takes its touches) around the search
          form and the toggle. */}
      {listVisible ? <View testID="nearby-list-backdrop" style={styles.listBackdrop} /> : null}
      {/* Everything over the map, in one column (spec 16 R11): the search form, the toggle and, on
          the map, the search error, then the list. Each starts below the real bottom of the one
          before it at any text size (no fixed offsets), and screen readers read them in this order
          (R15). box-none: the map takes the touches beside the controls. */}
      <View testID="map-overlay" style={styles.overlay} pointerEvents="box-none">
      <View style={styles.controls} pointerEvents="box-none">
      <View style={styles.searchForm}>
          <TextInput
            testID="search-input"
            style={styles.searchInput}
            placeholder="Buscar devs por techs"
            placeholderTextColor="#999"
            autoCapitalize="words"
            autoCorrect={false}
            maxFontSizeMultiplier={CONTROL_TEXT_CAP}
            returnKeyType="search"
            value={techs}
            onChangeText={text => setTechs(text)}
            onSubmitEditing={submitSearch}
          />

          {/* An icon only: the label is what a screen reader says (the list view needs it). */}
          <TouchableOpacity
            testID="search-button"
            accessibilityRole="button"
            accessibilityLabel="Buscar devs"
            onPress={submitSearch}
            style={styles.loadButton}
          >
            <MaterialIcons name="my-location" size={20} color="#FFF" />
          </TouchableOpacity>
      </View>
      <TouchableOpacity
        key={capKey('toggle')}
        testID="nearby-list-toggle"
        accessibilityRole="button"
        accessibilityLabel={listVisible ? NEARBY_MESSAGES.showMap : NEARBY_MESSAGES.showList}
        accessibilityHint={listVisible ? 'Mostra os devs no mapa' : 'Mostra os devs em uma lista, do mais próximo ao mais distante'}
        onPress={toggleList}
        style={styles.listToggle}
      >
        <MaterialIcons name={listVisible ? 'map' : 'list'} size={20} color="#FFF" />
        <Text style={styles.listToggleText} maxFontSizeMultiplier={CONTROL_TEXT_CAP}>
          {listVisible ? NEARBY_MESSAGES.showMap : NEARBY_MESSAGES.showList}
        </Text>
      </TouchableOpacity>
      {searchError && !listVisible ? (
        <Text key={capKey('map-search-error')} testID="search-error" accessibilityRole="alert" style={styles.searchError} maxFontSizeMultiplier={CONTROL_TEXT_CAP}>
          {searchError}
        </Text>
      ) : null}
      </View>
      {/* Last, after the search form and the toggle: screen readers reach them first. In the list
          view the search error sits above the rows, outside the scrolling list (QA-N17-4). */}
      {listVisible ? (
        <NearbyList
          devs={listedDevs}
          onOpenProfile={openProfile}
          header={searchError ? (
            <Text key={capKey('list-search-error')} testID="search-error" accessibilityRole="alert" style={styles.listSearchError} maxFontSizeMultiplier={CONTROL_TEXT_CAP}>
              {searchError}
            </Text>
          ) : null}
        />
      ) : null}
      </View>
      </View>
      {bannerVisible ? (
        <ProfileBanner
          key={capKey('profile-banner')}
          onCreate={openMyProfile}
          onDismiss={dismissBanner}
          maxHeight={bannerMaxHeight(screenHeight || windowHeight)}
        />
      ) : null}
    </View>
  );

}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  mapArea: {
    flex: 1,
  },
  map: {
    flex: 1
  },
  avatar: {
    width: 54,
    height: 54,
    borderRadius: 4,
    borderWidth: 4,
    borderColor: '#FFF',
  }, 
  callout: {
    width: 260,
  },
  devName: {
    fontWeight: 'bold',
    fontSize: 16,
  },
  devBio: {
    color: '#666',
    marginTop: 5,
  },
  devTechs: {
    marginTop: 5,
  },
  // Over the map (and the list view's backdrop), the whole map area. zIndex: drawn above the map;
  // its children keep their order for screen readers.
  // Written out: React Native 0.86 dropped the old "absolute fill object" export, and spreading
  // it added nothing (QA-MS-5).
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 5,
  },
  controls: {
    paddingTop: 20,
    paddingHorizontal: 20,
  },
  // The field and the button grow in height with the text (spec 16 R12), 50 pt at least.
  searchForm: {
    flexDirection: 'row',
  },
  searchInput: {
    flex: 1,
    minHeight: 50,
    paddingVertical: 8,
    backgroundColor: '#FFF',
    color: '#333',
    borderRadius: 25,
    paddingHorizontal: 25,
    fontSize: 16, 
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowOffset: {
      width: 4,
      height: 4,
    },
    elevation: 2,
  },
  loadButton: {
    width: 50,
    minHeight: 50,
    backgroundColor: colors.primary,
    borderRadius: 25,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: 15,
  },
  locationError: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 30,
  },
  locatingText: {
    marginTop: 16,
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
  },
  locationErrorText: {
    fontSize: 16,
    color: '#C0392B',
    textAlign: 'center',
  },
  retryButton: {
    marginTop: 20,
    height: 46,
    paddingHorizontal: 25,
    borderRadius: 23,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  retryButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
  },
  secondaryButton: {
    marginTop: 12,
    height: 46,
    paddingHorizontal: 25,
    borderRadius: 23,
    borderWidth: 2,
    borderColor: colors.secondary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  secondaryButtonText: {
    color: colors.secondary,
    fontWeight: 'bold',
    fontSize: 16,
  },
  // Below the search form and the list toggle, wrapping onto as many lines as it needs (R13).
  searchError: {
    marginTop: 10,
    padding: 10,
    borderRadius: 4,
    backgroundColor: '#FFF',
    color: '#C0392B',
    textAlign: 'center',
  },
  // Below the search form, above the map and the list, in both views, at the right: the map
  // keeps the touches to its left.
  listToggle: {
    alignSelf: 'flex-end',
    maxWidth: '100%',
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 46,
    paddingHorizontal: 20,
    paddingVertical: 6,
    borderRadius: 23,
    backgroundColor: colors.primary,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowOffset: {
      width: 4,
      height: 4,
    },
    elevation: 2,
  },
  listBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#F2F2F2',
  },
  listSearchError: {
    marginHorizontal: 20,
    marginBottom: 10,
    padding: 10,
    borderRadius: 4,
    backgroundColor: '#FFF',
    color: '#C0392B',
    textAlign: 'center',
  },
  listToggleText: {
    flexShrink: 1,
    marginLeft: 8,
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
  },
})

export default Main;