// src/services/installCheck.js: the first launch after an install removes any stored session
// (BUG-019, spec 11). The marker store (expo-file-system) and secure storage (expo-secure-store) are
// mocked with in-memory stores that survive a "process restart" (a fresh copy of the app modules).
jest.mock('expo-secure-store', () => {
  const store = new Map();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    __store: store,
    getItemAsync: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    setItemAsync: jest.fn(async (key, value) => { store.set(key, value); }),
    deleteItemAsync: jest.fn(async (key) => { store.delete(key); }),
  };
});
jest.mock('expo-file-system/legacy', () => {
  const files = new Map();
  return {
    __files: files,
    documentDirectory: 'file:///app/Documents/',
    getInfoAsync: jest.fn(async (uri) => ({ exists: files.has(uri), isDirectory: false })),
    writeAsStringAsync: jest.fn(async (uri, contents) => { files.set(uri, contents); }),
  };
});

const SecureStore = require('expo-secure-store');
const FileSystem = require('expo-file-system/legacy');

const TOKEN_KEY = 'devradar.session_token';
const MARKER_URI = 'file:///app/Documents/devradar.install-marker';
const OLD_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.cHJldmlvdXMtaW5zdGFsbA';
const NEW_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiIsImlhdCI6Mn0.bmV3LXNpZ24taW4';

/** A process start: fresh copies of the app modules (their in-memory state starts empty). */
function startProcess() {
  let modules;
  jest.isolateModules(() => {
    modules = {
      installCheck: require('../../../mobile/src/services/installCheck'),
      session: require('../../../mobile/src/services/session'),
    };
  });
  return modules;
}

describe('first launch after an install', () => {
  let logs;
  let calls;
  beforeEach(() => {
    SecureStore.__store.clear();
    FileSystem.__files.clear();
    jest.clearAllMocks();
    calls = [];
    FileSystem.getInfoAsync.mockImplementation(async (uri) => {
      calls.push('read marker');
      return { exists: FileSystem.__files.has(uri), isDirectory: false };
    });
    FileSystem.writeAsStringAsync.mockImplementation(async (uri, contents) => {
      calls.push('write marker');
      FileSystem.__files.set(uri, contents);
    });
    SecureStore.deleteItemAsync.mockImplementation(async (key) => {
      calls.push('delete session');
      SecureStore.__store.delete(key);
    });
    logs = ['log', 'info', 'warn', 'error', 'debug'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
  });
  afterEach(() => {
    jest.useRealTimers();
    logs.forEach((spy) => spy.mockRestore());
  });

  function warnings() {
    return logs[2].mock.calls.map((args) => args.map(String).join(' '));
  }
  /** Every console call, as text: never a token (AC-11). */
  function logged() {
    return logs.flatMap((spy) => spy.mock.calls).map((args) => args.map(String).join(' ')).join('\n');
  }

  it('no marker: removes the stored session, then writes the marker (AC-1, AC-2)', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    const { installCheck, session } = startProcess();
    await installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    expect(FileSystem.__files.get(MARKER_URI)).toBe('1');
    expect(session.getToken()).toBeNull();
    await expect(session.loadToken()).resolves.toBeNull();
    expect(warnings()).toEqual([]);
  });

  it('no marker and nothing stored: still writes the marker, starts signed out', async () => {
    const { installCheck, session } = startProcess();
    await installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    await expect(session.loadToken()).resolves.toBeNull();
  });

  it('marker present: nothing deleted or written, the session is restored (AC-3)', async () => {
    FileSystem.__files.set(MARKER_URI, '1');
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    const { installCheck, session } = startProcess();
    await installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker']);
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    await expect(session.loadToken()).resolves.toBe(OLD_TOKEN);
  });

  it('runs once per process: later calls get the same promise and read nothing (R5)', async () => {
    const { installCheck, session } = startProcess();
    const first = installCheck.runInstallCheck();
    expect(installCheck.runInstallCheck()).toBe(first);
    await first;
    await session.saveToken(NEW_TOKEN); // signed in after the first launch
    await installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe(NEW_TOKEN);
  });

  it('once per install: the next process finds the marker and keeps the new session (AC-4)', async () => {
    const first = startProcess();
    await first.installCheck.runInstallCheck();
    await first.session.saveToken(NEW_TOKEN);

    calls = [];
    const relaunched = startProcess();
    await relaunched.installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker']);
    await expect(relaunched.session.loadToken()).resolves.toBe(NEW_TOKEN);
  });

  it('marker unreadable: treated as absent, the session is wiped, one warning without a token (AC-8)', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    FileSystem.getInfoAsync.mockRejectedValueOnce(new Error('I/O error'));
    const { installCheck, session } = startProcess();
    await expect(installCheck.runInstallCheck()).resolves.toBeUndefined();
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    expect(FileSystem.__files.has(MARKER_URI)).toBe(true);
    await expect(session.loadToken()).resolves.toBeNull();
    expect(warnings()).toEqual(['Could not read the install marker, treating this as a new install: I/O error']);
    expect(logged()).not.toContain(OLD_TOKEN);
  });

  it('a marker read that never answers is given up after STEP_TIMEOUT_MS and treated as absent', async () => {
    jest.useFakeTimers();
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    FileSystem.getInfoAsync.mockImplementationOnce(() => new Promise(() => {}));
    const { installCheck, session } = startProcess();
    let done = false;
    const check = installCheck.runInstallCheck().then(() => { done = true; });
    await jest.advanceTimersByTimeAsync(installCheck.STEP_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await check;
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    await expect(session.loadToken()).resolves.toBeNull();
    expect(warnings()).toEqual([`Could not read the install marker, treating this as a new install: no answer within ${installCheck.STEP_TIMEOUT_MS} ms`]);
  });

  it('marker unwritable: signed out, one write attempt, no retry in this launch (AC-9)', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    FileSystem.writeAsStringAsync.mockImplementation(async () => {
      calls.push('write marker');
      throw new Error('disk full');
    });
    const { installCheck, session } = startProcess();
    await expect(installCheck.runInstallCheck()).resolves.toBeUndefined();
    await installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    await expect(session.loadToken()).resolves.toBeNull();
    expect(warnings()).toEqual(['Could not write the install marker: disk full']);

    // F2: the next launch runs the check again; its only effect is another wipe.
    await session.saveToken(NEW_TOKEN);
    calls = [];
    const relaunched = startProcess();
    await relaunched.installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    await expect(relaunched.session.loadToken()).resolves.toBeNull();
  });

  it('delete refused: the old token is not restored in this launch and no marker is written (AC-10, F3 option i)', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    SecureStore.deleteItemAsync.mockImplementationOnce(async () => {
      calls.push('delete session');
      throw new Error('interaction not allowed');
    });
    const { installCheck, session } = startProcess();
    await expect(installCheck.runInstallCheck()).resolves.toBeUndefined();
    expect(calls).toEqual(['read marker', 'delete session']);
    expect(FileSystem.__files.has(MARKER_URI)).toBe(false);
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe(OLD_TOKEN); // still stored...
    await expect(session.loadToken()).resolves.toBeNull(); // ...but never loaded
    expect(session.getToken()).toBeNull();
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(warnings()).toEqual(['Could not remove the stored session: interaction not allowed']);
    expect(logged()).not.toContain(OLD_TOKEN);

    // The next launch tries again, and this time the delete works.
    calls = [];
    const relaunched = startProcess();
    await relaunched.installCheck.runInstallCheck();
    expect(calls).toEqual(['read marker', 'delete session', 'write marker']);
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  it('delete refused: signing in afterwards stores and uses the new session', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    SecureStore.deleteItemAsync.mockRejectedValueOnce(new Error('interaction not allowed'));
    const { installCheck, session } = startProcess();
    await installCheck.runInstallCheck();
    await session.saveToken(NEW_TOKEN);
    await expect(session.loadToken()).resolves.toBe(NEW_TOKEN); // e.g. "Tentar novamente" later
  });

  it('a delete that never answers is given up after STEP_TIMEOUT_MS: signed out, no marker', async () => {
    jest.useFakeTimers();
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    SecureStore.deleteItemAsync.mockImplementationOnce(() => new Promise(() => {}));
    const { installCheck, session } = startProcess();
    const check = installCheck.runInstallCheck();
    await jest.advanceTimersByTimeAsync(installCheck.STEP_TIMEOUT_MS);
    await check;
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
    await expect(session.loadToken()).resolves.toBeNull();
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(warnings()).toEqual([`Could not remove the stored session: no answer within ${installCheck.STEP_TIMEOUT_MS} ms`]);
  });

  it('a marker write that never answers does not hold start-up', async () => {
    jest.useFakeTimers();
    FileSystem.writeAsStringAsync.mockImplementationOnce(() => new Promise(() => {}));
    const { installCheck, session } = startProcess();
    const check = installCheck.runInstallCheck();
    await jest.advanceTimersByTimeAsync(installCheck.STEP_TIMEOUT_MS);
    await check;
    await expect(session.loadToken()).resolves.toBeNull();
    expect(warnings()).toEqual([`Could not write the install marker: no answer within ${installCheck.STEP_TIMEOUT_MS} ms`]);
  });

  it('a marker store that throws synchronously is handled like a rejection', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    FileSystem.getInfoAsync.mockImplementationOnce(() => { throw new Error('native module missing'); });
    const { installCheck } = startProcess();
    await expect(installCheck.runInstallCheck()).resolves.toBeUndefined();
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  it('at most one read, one delete and one write; nothing else touches storage (AC-12)', async () => {
    SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
    const { installCheck } = startProcess();
    await installCheck.runInstallCheck();
    expect(FileSystem.getInfoAsync).toHaveBeenCalledTimes(1);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  describe('confirmInstall (after saveToken, QA-R19-1)', () => {
    it('writes the marker the check skipped after a refused delete; the next process keeps the session', async () => {
      SecureStore.__store.set(TOKEN_KEY, OLD_TOKEN);
      SecureStore.deleteItemAsync.mockRejectedValueOnce(new Error('interaction not allowed'));
      const { installCheck, session } = startProcess();
      await installCheck.runInstallCheck();
      expect(FileSystem.__files.has(MARKER_URI)).toBe(false);
      await session.saveToken(NEW_TOKEN);
      await expect(installCheck.confirmInstall()).resolves.toBeUndefined();
      expect(FileSystem.__files.get(MARKER_URI)).toBe('1');
      await installCheck.confirmInstall(); // already written: nothing more
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1);

      calls = [];
      const relaunched = startProcess();
      await relaunched.installCheck.runInstallCheck();
      expect(calls).toEqual(['read marker']);
      await expect(relaunched.session.loadToken()).resolves.toBe(NEW_TOKEN);
    });

    it('does nothing when the check found or wrote the marker', async () => {
      const first = startProcess();
      await first.installCheck.confirmInstall(); // also waits for the check
      expect(calls).toEqual(['read marker', 'delete session', 'write marker']);

      calls = [];
      const relaunched = startProcess();
      await relaunched.installCheck.confirmInstall();
      expect(calls).toEqual(['read marker']);
    });

    it('a failed write: one attempt per call, a warning, never rejects', async () => {
      FileSystem.writeAsStringAsync.mockImplementation(async () => {
        calls.push('write marker');
        throw new Error('disk full');
      });
      const { installCheck } = startProcess();
      await installCheck.runInstallCheck();
      await expect(installCheck.confirmInstall()).resolves.toBeUndefined();
      expect(calls).toEqual(['read marker', 'delete session', 'write marker', 'write marker']);
      expect(warnings()).toEqual(['Could not write the install marker: disk full', 'Could not write the install marker: disk full']);
    });

    it('a write that never answers is given up after STEP_TIMEOUT_MS', async () => {
      jest.useFakeTimers();
      SecureStore.deleteItemAsync.mockRejectedValueOnce(new Error('interaction not allowed'));
      const { installCheck } = startProcess();
      await installCheck.runInstallCheck();
      FileSystem.writeAsStringAsync.mockImplementationOnce(() => new Promise(() => {}));
      const confirm = installCheck.confirmInstall();
      await jest.advanceTimersByTimeAsync(installCheck.STEP_TIMEOUT_MS);
      await confirm;
      expect(warnings()).toEqual([
        'Could not remove the stored session: interaction not allowed',
        `Could not write the install marker: no answer within ${installCheck.STEP_TIMEOUT_MS} ms`,
      ]);
    });
  });

  it('makes no network call (F5): the module imports only the marker store and the session', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '../../../mobile/src/services/installCheck.js'), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
    expect(imports).toEqual(['./installMarker', './session']);
  });
});
