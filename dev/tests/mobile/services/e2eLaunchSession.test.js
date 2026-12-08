// src/services/e2eLaunchSession.js: the session token an E2E run passes at launch is read only in a
// build made with EXPO_PUBLIC_E2E=1. Babel inlines the variable into production bundles; under Jest
// it is read from process.env at call time, so each test sets it.
import { NativeModules, Platform, Settings } from 'react-native';

// react-native's iOS Settings needs its native module, which Jest has not.
jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: { getConstants: () => ({ settings: {} }), setValues: jest.fn(), deleteValues: jest.fn() },
}));

const { readE2ELaunchToken, takeE2ELaunchToken, E2E_TOKEN_ARG } = require('../../../mobile/src/services/e2eLaunchSession');

// A compact JWS shape (the backend's real tokens are HS256 JWTs).
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI4MTA0MzgifQ.c2lnbmF0dXJl';

describe('readE2ELaunchToken', () => {
  const originalFlag = process.env.EXPO_PUBLIC_E2E;
  const originalOS = Platform.OS;
  let settingsGet;
  let takeSessionToken;

  beforeEach(() => {
    settingsGet = jest.spyOn(Settings, 'get').mockReturnValue(TOKEN);
    // The Android in-app module (android/app/.../E2ELaunchArgs.kt), registered only in E2E builds.
    takeSessionToken = jest.fn(async () => TOKEN);
    NativeModules.DevRadarE2ELaunchArgs = { takeSessionToken };
  });
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_E2E;
    else process.env.EXPO_PUBLIC_E2E = originalFlag;
    Platform.OS = originalOS;
    settingsGet.mockRestore();
    delete NativeModules.DevRadarE2ELaunchArgs;
  });

  it('reads the "e2eSessionToken" launch argument', () => {
    expect(E2E_TOKEN_ARG).toBe('e2eSessionToken');
  });

  describe('without EXPO_PUBLIC_E2E=1 (every release build)', () => {
    // Anything but exactly "1" is off: unset, empty, "0", "true", " 1".
    it.each([[undefined], [''], ['0'], ['true'], [' 1'], ['1 ']])('is inert with EXPO_PUBLIC_E2E=%p', async (flag) => {
      if (flag === undefined) delete process.env.EXPO_PUBLIC_E2E;
      else process.env.EXPO_PUBLIC_E2E = flag;

      Platform.OS = 'android';
      await expect(readE2ELaunchToken()).resolves.toBeNull();
      expect(takeSessionToken).not.toHaveBeenCalled();

      Platform.OS = 'ios';
      await expect(readE2ELaunchToken()).resolves.toBeNull();
      expect(settingsGet).not.toHaveBeenCalled();
    });
  });

  describe('in a release bundle (__DEV__ false), even with EXPO_PUBLIC_E2E=1 (QA-E2E-1)', () => {
    const originalDev = global.__DEV__;
    afterEach(() => {
      global.__DEV__ = originalDev;
    });

    it('is inert on both platforms', async () => {
      process.env.EXPO_PUBLIC_E2E = '1';
      global.__DEV__ = false;
      Platform.OS = 'android';
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: false });
      expect(takeSessionToken).not.toHaveBeenCalled();
      Platform.OS = 'ios';
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: false });
      expect(settingsGet).not.toHaveBeenCalled();
    });
  });

  describe('with EXPO_PUBLIC_E2E=1 (an E2E test build)', () => {
    beforeEach(() => {
      process.env.EXPO_PUBLIC_E2E = '1';
    });

    it('takes the token from the in-app native module on Android', async () => {
      Platform.OS = 'android';
      await expect(readE2ELaunchToken()).resolves.toBe(TOKEN);
      expect(takeSessionToken).toHaveBeenCalledTimes(1);
      expect(settingsGet).not.toHaveBeenCalled();
    });

    it('takes the token from the launch arguments (NSUserDefaults) on iOS', async () => {
      Platform.OS = 'ios';
      await expect(readE2ELaunchToken()).resolves.toBe(TOKEN);
      expect(settingsGet).toHaveBeenCalledWith(E2E_TOKEN_ARG);
      expect(takeSessionToken).not.toHaveBeenCalled();
    });

    it('is null when no token was passed', async () => {
      Platform.OS = 'android';
      takeSessionToken.mockResolvedValue(null);
      await expect(readE2ELaunchToken()).resolves.toBeNull();
      Platform.OS = 'ios';
      settingsGet.mockReturnValue(null);
      await expect(readE2ELaunchToken()).resolves.toBeNull();
    });

    it('is null on Android when the module is missing (an APK built without the flag) or fails', async () => {
      Platform.OS = 'android';
      delete NativeModules.DevRadarE2ELaunchArgs;
      await expect(readE2ELaunchToken()).resolves.toBeNull();
      NativeModules.DevRadarE2ELaunchArgs = { takeSessionToken: jest.fn(async () => { throw new Error('boom'); }) };
      await expect(readE2ELaunchToken()).resolves.toBeNull();
    });

    it.each([
      ['a number', 42],
      ['an object', { token: TOKEN }],
      ['an empty string', ''],
      ['two segments', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI4MTA0MzgifQ'],
      ['four segments', `${TOKEN}.x`],
      ['whitespace around it', ` ${TOKEN}`],
      ['a line break', `${TOKEN}\n`],
      ['non-base64url characters', 'eyJ+.eyJ/.sig='],
      ['more than 2048 characters', `${TOKEN}${'a'.repeat(2048)}`],
    ])('ignores %s', async (label, value) => {
      Platform.OS = 'android';
      takeSessionToken.mockResolvedValue(value);
      await expect(readE2ELaunchToken()).resolves.toBeNull();
      Platform.OS = 'ios';
      settingsGet.mockReturnValue(value);
      await expect(readE2ELaunchToken()).resolves.toBeNull();
    });

    it('tells "nothing passed" from "something passed that is no token" (QA-E2E-4)', async () => {
      Platform.OS = 'android';
      takeSessionToken.mockResolvedValue(null);
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: false });
      takeSessionToken.mockResolvedValue('not a token');
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: true, token: null });
      takeSessionToken.mockResolvedValue(TOKEN);
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: true, token: TOKEN });

      Platform.OS = 'ios';
      settingsGet.mockReturnValue(undefined);
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: false });
      settingsGet.mockReturnValue(42);
      await expect(takeE2ELaunchToken()).resolves.toEqual({ present: true, token: null });
    });
  });
});
