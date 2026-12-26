// The texts Maestro flows 03, 09 and 10 assert or tap (spec dev/docs/14-mobile-profile-spec.md 6.3),
// and flow 11's (spec dev/docs/16-map-screen-usability-spec.md 6.3), are exposed on iOS as they are
// on Android. Maestro full-matches an element's text; on iOS it sees
// only accessibility elements, whose only text is their label (QA-MP1-1, found on flow 09 in
// delivery 1). The real navigator, SessionProvider, ProfileProvider, Main and MyProfile walk through
// each flow's states; every `assertVisible: "<text>"` / `tapOn: "<text>"` of the flow that matches
// something on Android must match something on iOS too. QA's
// qa/mobile-tests/unit/myProfileReview.test.js does the same for flow 09's form.
import fs from 'fs';
import path from 'path';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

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
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/Documents/',
  getInfoAsync: jest.fn(async () => ({ exists: true, isDirectory: false })),
  writeAsStringAsync: jest.fn(async () => {}),
}));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytes: (count) => new Uint8Array(count),
  digestStringAsync: async () => 'AAAA',
}));
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('react-native-maps', () => {
  const mockReact = require('react');
  const { View } = require('react-native');
  const MapView = (props) => mockReact.createElement(View, props);
  const Stub = ({ children }) => children || null;
  return { __esModule: true, default: MapView, Marker: Stub, Callout: Stub };
});
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('react-native-webview', () => {
  const { View } = require('react-native');
  return { WebView: View };
});
jest.mock('socket.io-client', () => {
  const fakeSocket = { auth: undefined, io: { opts: {} }, on: jest.fn(), off: jest.fn(), connect: jest.fn(), disconnect: jest.fn() };
  const factory = () => fakeSocket;
  return { __esModule: true, default: factory };
});

const SecureStore = require('expo-secure-store');
const Location = require('expo-location');
const { default: api } = require('../../mobile/src/services/api');
const { SessionProvider } = require('../../mobile/src/SessionContext');
const { default: Routes } = require('../../mobile/src/routes');

const MAESTRO = path.resolve(__dirname, '../../../qa/mobile-tests/maestro');
const USER = { github_id: 1, github_username: 'e2e-mobile-user', name: 'E2E e2e-mobile-user', avatar_url: null };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const OTHER = {
  _id: 'other',
  github_id: 2,
  github_username: 'e2e-react-dev',
  name: 'E2E e2e-react-dev',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates: [-46.6233, -23.5405] },
};

let renderer;
let stored;

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const hostNodes = () => renderer.root.findAll((node) => typeof node.type === 'string');
function pressable(testID) {
  const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
  if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
  return found[found.length - 1];
}
async function press(testID) {
  await act(async () => { pressable(testID).props.onPress(); });
  await flush();
}
async function typeIn(testID, text) {
  const [input] = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onChangeText === 'function');
  await act(async () => { input.props.onChangeText(text); });
}
async function back() {
  const navigation = renderer.root.findAll((node) => node.props.navigation && node.props.route && node.props.route.name === 'MyProfile')[0].props.navigation;
  await act(async () => { navigation.goBack(); });
  await flush();
}

/** The text a host node renders (its own string children and its descendants'). */
function renderedText(node) {
  return node.children.map((child) => (typeof child === 'string' ? child : renderedText(child))).join('');
}
function hiddenOnIos(node) {
  for (let current = node; current; current = current.parent) {
    if (typeof current.type === 'string' && current.props.accessibilityElementsHidden) return true;
  }
  return false;
}
function insideAccessibleAncestor(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (typeof current.type === 'string' && current.props.accessible === true) return true;
  }
  return false;
}

// What Maestro can match per element (the model of QA's QA-MP1-1 test): Android, every view's text
// and content description; iOS, only accessibility elements (a Text not inside another accessible
// element, or a view with accessible=true), never hidden ones, by their label (the
// accessibilityLabel if set, else the rendered text).
const seen = { android: new Set(), ios: new Set() };
function collect() {
  hostNodes().forEach((node) => {
    const { accessibilityLabel, placeholder } = node.props;
    const text = node.type === 'Text' ? renderedText(node) : '';
    [text, accessibilityLabel, placeholder].filter(Boolean).forEach((value) => seen.android.add(value));
    if (hiddenOnIos(node)) return;
    const isElement = (node.type === 'Text' && !insideAccessibleAncestor(node)) || node.props.accessible === true;
    if (!isElement) return;
    const label = accessibilityLabel != null ? accessibilityLabel : renderedText(node);
    if (label) seen.ios.add(label);
    if (placeholder) seen.ios.add(placeholder);
  });
}

const maestroMatches = (pattern, value) => new RegExp(`^(?:${pattern})$`, 's').test(value) || pattern === value;
const matchesOn = (platform) => (pattern) => [...seen[platform]].some((value) => maestroMatches(pattern, value));

/** The plain-text selectors of a flow: `assertVisible: "<text>"`, `assertNotVisible` excluded, and `tapOn: "<text>"`. */
function flowTexts(file) {
  return fs.readFileSync(path.join(MAESTRO, file), 'utf8')
    .split('\n')
    .map((line) => /^\s*-\s*(?:assertVisible|tapOn):\s*"(.*)"\s*$/.exec(line))
    .filter(Boolean)
    .map((match) => match[1]);
}

function installBackend() {
  api.defaults.adapter = async (config) => {
    const key = `${config.method.toUpperCase()} ${config.url}`;
    const answer = (status, data) => ({ status, statusText: String(status), headers: {}, config, data });
    const fail = (status, data) => {
      throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response: answer(status, data) });
    };
    const body = config.data ? JSON.parse(config.data) : null;
    const fromBody = () => ({
      _id: 'me',
      github_id: USER.github_id,
      github_username: USER.github_username,
      name: USER.name,
      techs: body.techs.split(','),
      location: { type: 'Point', coordinates: [body.longitude, body.latitude] },
    });
    switch (key) {
      case 'GET /auth/me': return answer(200, USER);
      case 'GET /devs/me': return stored ? answer(200, stored) : fail(404, { code: 'dev_not_found' });
      case 'POST /devs': stored = stored || fromBody(); return answer(200, stored);
      case 'PUT /devs/me': stored = fromBody(); return answer(200, stored);
      case 'DELETE /devs/me': stored = null; return answer(204, '');
      case 'GET /search': {
        const techs = String(config.params.techs).split(',');
        return answer(200, { devs: [OTHER, stored].filter((dev) => dev && dev.techs.some((tech) => techs.includes(tech))) });
      }
      default: throw Object.assign(new Error(`unexpected ${key}`), { config });
    }
  };
}

async function launch() {
  await act(async () => {
    renderer = TestRenderer.create(<SessionProvider><Routes /></SessionProvider>, { createNodeMock: () => ({}) });
  });
  await flush();
  await flush();
}

describe('Maestro flows 03, 09, 10 and 11: their text selectors work on iOS too', () => {
  let warn;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    SecureStore.__store.clear();
    SecureStore.__store.set('devradar.session_token', 'stored-token');
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    seen.android.clear();
    seen.ios.clear();
    stored = null;
    installBackend();
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  function expectSameOnIos(file, mustMatch) {
    const texts = flowTexts(file);
    const onAndroid = texts.filter(matchesOn('android'));
    // Not vacuous: the flow's key selectors are found at all.
    expect(onAndroid).toEqual(expect.arrayContaining(mustMatch));
    expect(onAndroid.filter((pattern) => !matchesOn('ios')(pattern))).toEqual([]);
  }

  it('flow 09: the banner, the registration form, back to the map', async () => {
    await launch();
    collect();
    await press('profile-banner-create');
    collect();
    await typeIn('profile-tech-input', 'ReactJS');
    await press('profile-tech-add');
    collect();
    await press('profile-save');
    collect();
    await back();
    collect();
    expectSameOnIos('09-profile-register.yaml', ['Você ainda não aparece para outros devs.', 'Remover ReactJS', '1 de 30 techs', 'Sair']);
  });

  it('flow 10: edit, remove and add a chip, update, delete and confirm, back to the list', async () => {
    stored = {
      _id: 'me',
      github_id: USER.github_id,
      github_username: USER.github_username,
      name: USER.name,
      techs: ['ReactJS', 'Go'],
      location: { type: 'Point', coordinates: [-46.6333, -23.5505] },
    };
    await launch();
    await press('nearby-list-toggle');
    await typeIn('search-input', 'ReactJS');
    await press('search-button');
    collect();
    await press('my-profile-button');
    collect();
    await press('profile-tech-remove-1');
    collect();
    await typeIn('profile-tech-input', 'Rust');
    await press('profile-tech-add');
    collect();
    await press('profile-save');
    collect();
    await press('profile-delete');
    collect();
    await press('profile-delete-confirm');
    collect();
    await back();
    collect();
    expectSameOnIos('10-profile-edit-delete.yaml', [
      'E2E e2e-react-dev.*', 'Remover ReactJS', 'Remover Go', '2 de 30 techs', '1 de 30 techs', 'Remover Rust',
      'Excluir seu perfil do DevRadar.*', 'Cancelar', '0 de 30 techs', 'Você ainda não aparece para outros devs.', 'Sair',
    ]);
  });

  it('flow 11: the empty search\'s message, then "ReactJS" with the search key and the row\'s "Ver perfil"', async () => {
    await launch();
    await press('nearby-list-toggle');
    await press('search-button');
    collect();
    await typeIn('search-input', 'ReactJS');
    const [input] = renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onSubmitEditing === 'function');
    await act(async () => { input.props.onSubmitEditing({ nativeEvent: { text: 'ReactJS' } }); });
    await flush();
    collect();
    expectSameOnIos('11-search-empty-and-keyboard.yaml', ['Digite pelo menos uma tech para buscar. Ex.: ReactJS', 'E2E e2e-react-dev.*']);
  });

  it('flow 03: location denied, then "Meu perfil" explains it is needed', async () => {
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    await launch();
    collect();
    await press('my-profile-button');
    collect();
    expectSameOnIos('03-permission-denied-no-crash.yaml', ['Sair', '(Permita o acesso à localização.*|A localização está bloqueada.*)']);
  });
});
