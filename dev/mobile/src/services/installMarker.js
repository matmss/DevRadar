// The install marker (spec 11, BUG-019): a small file that says "this install has launched
// before". services/installCheck.js reads it at start-up, before the session is restored.
//
// It is a file in the app's document directory (expo-file-system), which the OS deletes with the
// app on iOS and Android, unlike the iOS Keychain where expo-secure-store keeps the session. It is
// never in the Keychain or expo-secure-store, and it holds a constant, no secret.
//  - iOS: <app container>/Documents. Deleted on uninstall. An iCloud/device backup may carry it to
//    a restored device, but never the session: the token is WHEN_UNLOCKED_THIS_DEVICE_ONLY, which
//    no backup migrates, so the restored app starts signed out anyway.
//  - Android: Context.getFilesDir(). Deleted on uninstall. Not in Auto Backup: the backup rules
//    from the expo-secure-store config plugin (res/xml/secure_store_backup_rules.xml and
//    secure_store_data_extraction_rules.xml) include only shared preferences, so the "file"
//    domain is left out.
// The legacy API (expo-file-system/legacy) is used on purpose: the app's minSdk is 24 and the
// newer File API's Android module is declared for API 26+.
import * as FileSystem from 'expo-file-system/legacy';

export const INSTALL_MARKER_FILE = 'devradar.install-marker';
const MARKER_CONTENT = '1';

/** @returns {string} the marker's file:// URI */
function markerUri() {
  const dir = FileSystem.documentDirectory;
  if (typeof dir !== 'string' || dir === '') throw new Error('no document directory');
  return `${dir}${INSTALL_MARKER_FILE}`;
}

/**
 * One local read: does the marker exist?
 * @returns {Promise<boolean>} rejects if the file system cannot answer
 */
export async function hasInstallMarker() {
  const info = await FileSystem.getInfoAsync(markerUri());
  if (!info || typeof info.exists !== 'boolean') throw new Error('unexpected file info');
  return info.exists;
}

/**
 * Writes the marker (overwrites one that is there).
 * @returns {Promise<void>} rejects if it cannot be written
 */
export async function writeInstallMarker() {
  await FileSystem.writeAsStringAsync(markerUri(), MARKER_CONTENT);
}
