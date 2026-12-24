// QA, spec 14 PR 1 review, QA-MP1-2 (AC-32 on Android): with the keyboard open, the lower half of
// "Meu perfil" (the location buttons, the disclosure, Salvar, the notices and errors) cannot be
// scrolled above it.
//
// The app is edge-to-edge on Android (dev/mobile/android/gradle.properties edgeToEdgeEnabled=true:
// ReactActivity calls WindowCompat.setDecorFitsSystemWindows(window, false), RN WindowUtil.kt).
// Then android:windowSoftInputMode="adjustResize" no longer shrinks the window: the system only
// dispatches IME insets, and nothing in RN 0.86 or react-native-screens applies them to a stack
// screen (RN's ReactRootView only emits keyboardDidShow; react-native-screens only handles them for
// form sheets). The form's ScrollView keeps its full height, so its last ~keyboard-height of
// content stays under the keyboard even at the end of the scroll. MyProfile's only keyboard
// handling is ScrollView `automaticallyAdjustKeyboardInsets`, which is iOS-only. The pre-existing
// screens never had an input low on the screen (the map's search field is at the top).
//
// Rendered as Android (Platform.OS and Platform.select): the screen must take the keyboard into
// account itself, either inside a KeyboardAvoidingView with a behavior, or by making room for the
// height a keyboardDidShow event reports.
import React from 'react';
import fs from 'fs';
import path from 'path';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(async () => ({ granted: true, status: 'granted', canAskAgain: true })),
  getForegroundPermissionsAsync: jest.fn(async () => ({ granted: true, status: 'granted', canAskAgain: true })),
  getCurrentPositionAsync: jest.fn(async () => ({ coords: { latitude: -23.5505, longitude: -46.6333 } })),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('../../../dev/mobile/src/services/session', () => ({ getToken: jest.fn(() => 'token-1') }));
jest.mock('../../../dev/mobile/src/SessionContext', () => ({ useSession: () => ({ signOut: jest.fn() }) }));

const ReactNative = require('react-native');

const { Platform, Keyboard, KeyboardAvoidingView, AppState } = ReactNative;
const ANDROID_DIR = path.resolve(__dirname, '../../../dev/mobile/android');
const KEYBOARD_HEIGHT = 320;

const originalOS = Platform.OS;
const originalSelect = Platform.select;

describe('QA-MP1-2: "Meu perfil" on Android keeps the form reachable with the keyboard open (AC-32)', () => {
  let renderer;
  let keyboardListeners;
  let warn;

  beforeAll(() => {
    Platform.OS = 'android';
    Platform.select = (spec) => ('android' in spec ? spec.android : 'native' in spec ? spec.native : spec.default);
  });
  afterAll(() => {
    Platform.OS = originalOS;
    Platform.select = originalSelect;
  });
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    AppState.addEventListener.mockImplementation(() => ({ remove: jest.fn() }));
    keyboardListeners = [];
    jest.spyOn(Keyboard, 'addListener').mockImplementation((event, listener) => {
      keyboardListeners.push({ event, listener });
      return { remove: () => { keyboardListeners = keyboardListeners.filter((entry) => entry.listener !== listener); } };
    });
    const { default: api } = require('../../../dev/mobile/src/services/api');
    api.defaults.adapter = async (config) => {
      const data = { error: 'Developer not found', code: 'dev_not_found', details: [] };
      throw Object.assign(new Error('Request failed with status code 404'), { config, response: { status: 404, data, headers: {}, config } });
    };
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    Keyboard.addListener.mockRestore();
    warn.mockRestore();
  });

  it('precondition: the Android app is edge-to-edge with adjustResize (so the window is not resized for the keyboard)', () => {
    const gradle = fs.readFileSync(path.join(ANDROID_DIR, 'gradle.properties'), 'utf8');
    const manifest = fs.readFileSync(path.join(ANDROID_DIR, 'app/src/main/AndroidManifest.xml'), 'utf8');
    expect(gradle).toMatch(/^edgeToEdgeEnabled=true$/m);
    expect(manifest).toMatch(/windowSoftInputMode="adjustResize"/);
  });

  it('the form makes room for the keyboard itself', async () => {
    const { ProfileProvider } = require('../../../dev/mobile/src/ProfileContext');
    const { default: MyProfile } = require('../../../dev/mobile/src/pages/MyProfile');
    await act(async () => {
      renderer = TestRenderer.create(
        <ProfileProvider session={{ github_id: 1, github_username: 'octocat' }}>
          <MyProfile />
        </ProfileProvider>,
        { createNodeMock: () => ({}) },
      );
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    const screens = renderer.root.findAll((node) => node.props.testID === 'my-profile-screen' && typeof node.type === 'string');
    expect(screens.length).toBeGreaterThan(0);
    expect(renderer.root.findAll((node) => node.props.testID === 'profile-save' && typeof node.type === 'string').length).toBeGreaterThan(0);

    // Either a KeyboardAvoidingView with a behavior around the form ...
    const avoiding = renderer.root.findAll((node) => node.type === KeyboardAvoidingView && Boolean(node.props.behavior));
    if (avoiding.length > 0) return;

    // ... or the keyboard's height reaches the layout once Android reports it.
    const numbers = () => {
      const found = new Set();
      const walk = (value) => {
        if (typeof value === 'number') found.add(value);
        else if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') Object.values(value).forEach(walk);
      };
      renderer.root.findAll((node) => typeof node.type === 'string').forEach((node) => {
        walk(node.props.style);
        walk(node.props.contentContainerStyle);
        walk(node.props.contentInset);
      });
      return found;
    };
    const before = numbers();
    const shows = keyboardListeners.filter(({ event }) => event === 'keyboardDidShow');
    await act(async () => {
      shows.forEach(({ listener }) => listener({
        endCoordinates: { height: KEYBOARD_HEIGHT, screenY: 914 - KEYBOARD_HEIGHT, screenX: 0, width: 411 },
        duration: 0,
        easing: 'keyboard',
      }));
    });
    const roomMade = [...numbers()].some((value) => value >= KEYBOARD_HEIGHT && !before.has(value));
    // Fails today: no KeyboardAvoidingView, no keyboard listener; on Android only
    // automaticallyAdjustKeyboardInsets (iOS-only) is set.
    expect({ keyboardListeners: shows.length, roomMade }).toEqual({ keyboardListeners: expect.any(Number), roomMade: true });
  });

  // QA-MP1-5 (fix round 444c0c4): the KeyboardAvoidingView is there, but it shrinks the form by the
  // keyboard's overlap with the KAV's own frame, computed as `frame.y + frame.height - screenY`
  // (RN 0.86 KeyboardAvoidingView.js). `frame` comes from onLayout, relative to the parent: y is 0
  // at the top of the stack screen, under the native header, while the keyboard's screenY is in
  // window coordinates. Without keyboardVerticalOffset = the header height, the form still ends a
  // header height (about 80 dp: status bar plus toolbar) below the keyboard's top, which at the
  // end of the scroll is Salvar (48 dp) plus the content's 40 dp bottom padding.
  it('QA-MP1-5: below the stack header, the form ends at the keyboard\'s top, not under it', async () => {
    const { HeaderHeightContext } = require('@react-navigation/elements');
    const { ProfileProvider } = require('../../../dev/mobile/src/ProfileContext');
    const { default: MyProfile } = require('../../../dev/mobile/src/pages/MyProfile');

    // A Pixel 6a-sized window (dp): native-stack header 80 (24 status bar + 56 toolbar), the
    // screen below it 834 high, a 320 dp keyboard whose top is at window y 594.
    const WINDOW_HEIGHT = 914;
    const HEADER_HEIGHT = 80;
    const SCREEN_HEIGHT = WINDOW_HEIGHT - HEADER_HEIGHT;
    const KEYBOARD_TOP = WINDOW_HEIGHT - KEYBOARD_HEIGHT;
    const inWindow = (callback) => callback(0, HEADER_HEIGHT, 411, SCREEN_HEIGHT);

    await act(async () => {
      renderer = TestRenderer.create(
        <HeaderHeightContext.Provider value={HEADER_HEIGHT}>
          <ProfileProvider session={{ github_id: 1, github_username: 'octocat' }}>
            <MyProfile />
          </ProfileProvider>
        </HeaderHeightContext.Provider>,
        // A fix that measures where the screen sits in the window gets the same geometry.
        { createNodeMock: () => ({ measureInWindow: inWindow, measure: (cb) => cb(0, 0, 411, SCREEN_HEIGHT, 0, HEADER_HEIGHT) }) },
      );
    });
    const settle = async () => {
      for (let i = 0; i < 3; i++) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      }
    };
    await settle();
    expect(renderer.root.findAll((node) => node.props.testID === 'profile-save' && typeof node.type === 'string').length).toBeGreaterThan(0);

    // The screen's outermost view, and what the native layout reports for it (relative to the
    // screen container, as onLayout does).
    const outer = () => renderer.root.findAll((node) => typeof node.type === 'string')[0];
    const flat = () => {
      const { StyleSheet } = require('react-native');
      return StyleSheet.flatten(outer().props.style) || {};
    };
    const layOut = async (height) => {
      const { onLayout } = outer().props;
      if (!onLayout) return;
      await act(async () => {
        await onLayout({ persist() {}, nativeEvent: { layout: { x: 0, y: 0, width: 411, height } } });
      });
      await settle();
    };
    await layOut(SCREEN_HEIGHT);

    // Android reports the keyboard (RN ReactRootView: screenY = the visible frame's bottom).
    const shows = keyboardListeners.filter(({ event }) => event === 'keyboardDidShow');
    expect(shows.length).toBeGreaterThan(0);
    await act(async () => {
      shows.forEach(({ listener }) => listener({
        endCoordinates: { height: KEYBOARD_HEIGHT, screenY: KEYBOARD_TOP, screenX: 0, width: 411 },
        duration: 0,
        easing: 'keyboard',
      }));
    });
    await settle();
    // The new height is laid out natively, and reported again.
    const shrunk = typeof flat().height === 'number' ? flat().height : SCREEN_HEIGHT;
    await layOut(shrunk);

    const style = flat();
    const height = typeof style.height === 'number' ? style.height : SCREEN_HEIGHT;
    const paddingBottom = typeof style.paddingBottom === 'number' ? style.paddingBottom : 0;
    const formBottomInWindow = HEADER_HEIGHT + height - paddingBottom;
    // Fails today: 674 (the form's last 80 dp, Salvar included, under the keyboard).
    expect(formBottomInWindow).toBeLessThanOrEqual(KEYBOARD_TOP + 1);
  });
});
