// QA, nearby devs list review (spec dev/docs/12-nearby-list-spec.md, BUG-017 mitigation, branch
// fix/bug-017-nearby-list). DEV's own tests are dev/tests/mobile/pages/MainNearbyList.test.js and
// services/nearbyList.test.js; these cover what they cannot see.
//
// QA-N17-1: the View around the MapView (Main.js, spec D1 "hidden, not unmounted") only carries
// importantForAccessibility / accessibilityElementsHidden, and only while the list is shown. With
// their defaults ('auto', false) and a flex style alone, Fabric flattens that View away
// (ReactCommon/react/renderer/components/view/ViewShadowNode.cpp: nothing in its props "forms a
// view"); with 'no-hide-descendants' / true it is a real native view. So every toggle flips the
// wrapper between flattened and not, and Fabric moves the native map between two native parents
// (Remove + Insert of the same view). On Android, react-native-maps 1.27.2's MapView handles the
// detach by saving its state, onPause/onStop, clearing its markers and, on the re-attach,
// onCreate(saved) + onMapReady + re-adding every marker (android/.../MapView.java
// onDetachedFromWindow / onAttachedToWindow): the re-creation D1 keeps the map mounted to avoid.
// react-test-renderer does not flatten, so the check models Fabric's rule on the props instead.
//
// QA-N17-2: the row's profile button shows "Ver perfil" but is named "Abrir perfil de <name> no
// GitHub": the visible text is not in the accessible name (WCAG 2.5.3 Label in Name), so a Voice
// Control / Voice Access user saying "Ver perfil" (what they see) does not reach it.
//
// QA-N17-3: a failed search is never announced. Its error is a Text with accessibilityRole
// "alert", which neither TalkBack nor VoiceOver announces by itself (Main.js says so for the
// location messages, which it announces explicitly). In the list view, the screen-reader path of
// this spec (US-1), a successful search says "N devs encontrados" and a failed one says nothing.
//
// QA-N17-4: see the test (the list view's search error scrolls away with the rows).
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { StyleSheet } from 'react-native';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
// The map is one native view (testID map-view), as react-native-maps' native component is.
jest.mock('react-native-maps', () => {
  const { View } = require('react-native');
  const Stub = ({ children }) => children || null;
  return { __esModule: true, default: View, Marker: Stub, Callout: Stub };
});
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('socket.io-client', () => {
  const fakeSocket = {
    auth: undefined,
    io: { opts: {} },
    on: jest.fn(),
    off: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
  };
  const factory = () => fakeSocket;
  factory.fakeSocket = fakeSocket;
  return { __esModule: true, default: factory };
});
jest.mock('../../../dev/mobile/src/services/session', () => ({ getToken: jest.fn() }));

const Location = require('expo-location');
const { AccessibilityInfo } = require('react-native');
const { getToken } = require('../../../dev/mobile/src/services/session');
const { default: api } = require('../../../dev/mobile/src/services/api');
const { MESSAGES } = require('../../../dev/mobile/src/services/authErrors');
const { default: Main } = require('../../../dev/mobile/src/pages/Main');

const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const ANA = {
  _id: 'ana',
  github_username: 'ana',
  name: 'Ana',
  bio: '',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates: [-46.634, -23.551] },
};

/**
 * Whether Fabric keeps a host View with these props as a native view (ViewShadowNode::initialize,
 * RN 0.86, plus Android's HostPlatformViewTraitsInitializer). False means it is flattened: its
 * children are mounted into the nearest native ancestor instead.
 * @param {object} props
 * @returns {boolean}
 */
function formsNativeView(props) {
  const style = StyleSheet.flatten(props.style) || {};
  const meaningfulColor = (color) => color != null && color !== 'transparent';
  const hasBorder = ['borderWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth',
    'borderLeftWidth', 'borderStartWidth', 'borderEndWidth'].some((key) => style[key] != null);
  return props.collapsable === false
    || props.pointerEvents === 'none' || props.pointerEvents === 'box-only'
    || style.pointerEvents === 'none' || style.pointerEvents === 'box-only'
    || props.nativeID != null
    || props.accessible === true
    || (style.opacity != null && style.opacity !== 1)
    || (Array.isArray(style.transform) && style.transform.length > 0)
    || style.zIndex != null
    || style.display === 'none'
    || style.overflow === 'hidden' || style.overflow === 'scroll'
    || meaningfulColor(style.shadowColor)
    || props.accessibilityElementsHidden === true
    || props.accessibilityViewIsModal === true
    || (props.importantForAccessibility != null && props.importantForAccessibility !== 'auto')
    || props.removeClippedSubviews === true
    || (style.elevation != null && style.elevation !== 0)
    || meaningfulColor(style.backgroundColor)
    || hasBorder
    || props.testID != null
    || props.focusable === true
    || props.renderToHardwareTextureAndroid === true
    || props.needsOffscreenAlphaCompositing === true;
}

let renderers = [];
let warn;

async function mount() {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(<Main navigation={{ navigate: jest.fn() }} />);
  });
  renderers.push(renderer);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const root = renderer.root;
  const host = (testID) => root.findAll((node) => node.props.testID === testID && typeof node.type === 'string');
  const press = async (testID) => {
    const [touchable] = root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
    if (!touchable) throw new Error(`Nothing to press with testID ${testID}`);
    await act(async () => { touchable.props.onPress(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  // An empty field sends no search (spec 16 R19): "search-button" types a tech first if needed.
  const pressOrSearch = async (testID) => {
    if (testID === 'search-button') {
      const [input] = root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
      if (!input.props.value) await act(async () => { input.props.onChangeText('ReactJS'); });
    }
    await press(testID);
  };
  return { root, host, press: pressOrSearch };
}

/**
 * How many host Views up from the map its native parent is (the first one Fabric keeps), or -1
 * when every host View above it is flattened (the map then sits in the screen's own container).
 */
function nativeParentOfMap(view) {
  const [map] = view.host('map-view');
  let node = map.parent;
  let hops = 0;
  while (node) {
    if (typeof node.type === 'string') {
      if (formsNativeView(node.props)) return hops;
      hops += 1;
    }
    node = node.parent;
  }
  return -1;
}

describe('QA review: the nearby devs list (spec 12)', () => {
  let searchAnswer;

  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    getToken.mockReturnValue('token-1');
    [
      Location.requestForegroundPermissionsAsync,
      Location.getForegroundPermissionsAsync,
      Location.getCurrentPositionAsync,
      AccessibilityInfo.announceForAccessibility,
      AccessibilityInfo.announceForAccessibilityWithOptions,
    ].forEach((mock) => mock.mockReset());
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    searchAnswer = { devs: [] };
    api.defaults.adapter = async (config) => {
      if (searchAnswer.fail) throw searchAnswer.fail(config);
      return { status: 200, statusText: 'OK', headers: {}, config, data: { devs: searchAnswer.devs } };
    };
  });

  afterEach(async () => {
    for (const renderer of renderers) await act(async () => renderer.unmount());
    renderers = [];
    warn.mockRestore();
  });

  it('QA-N17-1: the native map keeps the same native parent in both views (toggling never re-parents it)', async () => {
    searchAnswer = { devs: [ANA] };
    const view = await mount();
    await view.press('search-button');
    const onMap = nativeParentOfMap(view);

    await view.press('nearby-list-toggle');
    expect(view.host('nearby-list')).toHaveLength(1);
    const onList = nativeParentOfMap(view);

    await view.press('nearby-list-toggle');
    const backOnMap = nativeParentOfMap(view);

    // On the branch: -1 on the map (the wrapper is flattened), 0 under the list (the wrapper is a
    // native view): Fabric moves the map into the wrapper and out again on every toggle.
    expect({ onMap, onList, backOnMap }).toEqual({ onMap: onList, onList, backOnMap: onList });
  });

  it('QA-N17-2: the profile button\'s accessible name contains its visible text "Ver perfil" (Label in Name)', async () => {
    searchAnswer = { devs: [ANA] };
    const view = await mount();
    await view.press('search-button');
    await view.press('nearby-list-toggle');
    const [button] = view.root.findAll((node) => node.props.testID === 'nearby-item-profile-ana'
      && typeof node.props.onPress === 'function');
    const visible = button.findAll((node) => typeof node.type === 'string' && node.type === 'Text')
      .map((node) => [node.props.children].flat().join(''))
      .join(' ');
    expect(visible).toBe('Ver perfil');
    expect(button.props.accessibilityLabel.toLowerCase()).toContain(visible.toLowerCase());
  });

  it('QA-N17-3: a failed search from the list view is announced to screen readers, as a successful one is', async () => {
    const view = await mount();
    await view.press('nearby-list-toggle');
    searchAnswer = {
      fail: (config) => {
        const error = new Error('Request failed with status code 500');
        error.config = config;
        error.response = { status: 500, statusText: '500', headers: {}, config, data: { code: 'internal_error' } };
        return error;
      },
    };
    await view.press('search-button');
    expect(view.host('search-error')).toHaveLength(1);
    const announced = [
      ...AccessibilityInfo.announceForAccessibility.mock.calls,
      ...AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls,
    ].map(([message]) => message);
    expect(announced).toContain(MESSAGES.searchFailed);
  });

  // QA-N17-4: in the list view the search error is the FlatList's header (spec D9), i.e. part of
  // the scrolled content. A user who has scrolled down the rows and searches again from the fixed
  // search form gets the error at scroll offset 0, off screen, while the old rows stay (a failed
  // search keeps them, AC-8): no visible sign the search failed. The check: the error is not
  // inside the scrollable list (a fix that scrolls the list to the top on an error instead would
  // need this test adjusted).
  it('QA-N17-4: in the list view the search error stays on screen, outside the scrolled rows', async () => {
    searchAnswer = { devs: [ANA] };
    const view = await mount();
    await view.press('search-button');
    await view.press('nearby-list-toggle');
    searchAnswer = {
      fail: (config) => {
        const error = new Error('Network Error');
        error.config = config;
        return error;
      },
    };
    await view.press('search-button');
    expect(view.host('search-error')).toHaveLength(1);
    expect(view.host('nearby-item-ana')).toHaveLength(1);
    const [list] = view.host('nearby-list');
    const errorsInsideList = list
      .findAll((node) => node.props.testID === 'search-error' && typeof node.type === 'string')
      .map((node) => `${node.props.testID}: ${node.props.children}`);
    expect(errorsInsideList).toEqual([]);
  });
});
