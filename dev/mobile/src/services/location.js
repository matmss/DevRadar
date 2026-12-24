// How the app reads the device position: the map screen (pages/Main.js) and "Meu perfil"
// (pages/MyProfile.js, spec dev/docs/14-mobile-profile-spec.md R10) follow the same rules, so both
// use these.
import { getCurrentPositionAsync, Accuracy } from 'expo-location';

// getCurrentPositionAsync has no timeout of its own (expo-location 57; Android's getCurrentLocation
// can wait for a fix forever, e.g. a cold GPS indoors): after this long the screen says the
// location is unavailable and "Tentar novamente" works again. The timer is wall-clock time, also
// while the app is not in front (e.g. Android's own "turn on location" dialog, shown by the read
// itself), so a read that answers after its timeout still shows the map if nothing happened in
// between (QA-LS-2, see Main.js loadInitialPosition).
export const LOCATION_TIMEOUT_MS = 15000;

// Balanced (about 100 m: Wi-Fi and cell, little GPS) is plenty for a 10 km search radius and answers
// quickly indoors. expo-location's default is Balanced too; the old `enableHighAccuracy: true` is a
// browser geolocation option that expo-location ignores, so this changes no behaviour, it only says
// what the app asks for. High would mean GPS, more battery, and more reads hitting the timeout.
export const LOCATION_ACCURACY = Accuracy.Balanced;

/**
 * The current position, or a rejection after `ms`. On timeout the error carries the read itself
 * as `lateRead`, which the caller may keep listening to.
 * @param {number} ms
 * @param {{ current: any }} timerRef - holds the timer, so unmounting can clear it
 */
export function currentPositionWithin(ms, timerRef) {
  const read = Promise.resolve().then(() => getCurrentPositionAsync({ accuracy: LOCATION_ACCURACY }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const timeout = new Error(`No position within ${ms} ms`);
      timeout.lateRead = read;
      reject(timeout);
    }, ms);
    timerRef.current = timer;
    const settle = (done) => (value) => {
      clearTimeout(timer);
      done(value);
    };
    read.then(settle(resolve), settle(reject));
  });
}
