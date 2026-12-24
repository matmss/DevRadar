// QA, spec 14 PR 1 review ("Meu perfil": header entry, tech chips, register, edit; spec
// dev/docs/14-mobile-profile-spec.md). DEV's own tests are dev/tests/mobile/pages/MyProfile.test.js,
// services/techChips.test.js and friends; these cover what they don't.
//
// QA-MP1-1: Maestro flow 09 asserts `assertVisible: "Sua posição atual.*"`. Maestro full-matches the
//   regex against an element's text, hint or accessibility text. On Android the TextView's text is
//   "Sua posição atual: -23.5505, -46.6333" and matches. On iOS, XCUITest exposes only the
//   element's label, and `profile-location-value` has an accessibilityLabel that starts with
//   "Localização: ", so nothing on screen matches: flow 09 fails on iOS at that step.
// QA-MP1-3: "Defina sua localização antes de salvar." stays under the location once the device
//   position (being read when Salvar was tapped) has arrived and is selected.
// QA-MP1-4: an entry that repeats a part refused as over-long or over-limit says
//   "<tech> já está na lista." for a tech that is not in the list.
//
// Real MyProfile, TechChips, ProfileProvider and api service (a fake HTTP adapter); expo-location,
// the session token and useSession are mocked, as in DEV's tests.
import React from 'react';
import fs from 'fs';
import path from 'path';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('../../../dev/mobile/src/services/session', () => ({ getToken: jest.fn() }));
const mockSession = { signOut: jest.fn() };
jest.mock('../../../dev/mobile/src/SessionContext', () => ({ useSession: () => mockSession }));

const Location = require('expo-location');
const { AccessibilityInfo, AppState } = require('react-native');
const { getToken } = require('../../../dev/mobile/src/services/session');
const { default: api } = require('../../../dev/mobile/src/services/api');
const { ProfileProvider } = require('../../../dev/mobile/src/ProfileContext');
const { default: MyProfile } = require('../../../dev/mobile/src/pages/MyProfile');
const { addTechs, MAX_TECHS } = require('../../../dev/mobile/src/services/techChips');

const FLOW_09 = path.resolve(__dirname, '../maestro/09-profile-register.yaml');

const USER = { github_id: 1, github_username: 'octocat' };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const GRANTED = { granted: true, status: 'granted', canAskAgain: true };
const NO_PROFILE = [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

let requests;
function installBackend(backend) {
  api.defaults.adapter = async (config) => {
    const key = `${config.method.toUpperCase()} ${config.url}`;
    requests.push({ key, body: config.data ? JSON.parse(config.data) : undefined });
    const [status, data] = await backend[key]();
    const response = { status, statusText: String(status), headers: {}, config, data };
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response });
    return response;
  };
}

const flush = async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

let renderer;
async function mount() {
  await act(async () => {
    renderer = TestRenderer.create(
      <ProfileProvider session={USER}>
        <MyProfile />
      </ProfileProvider>,
      { createNodeMock: () => ({}) },
    );
  });
  await flush();
}

const hostNodes = () => renderer.root.findAll((node) => typeof node.type === 'string');
const byTestId = (testID) => hostNodes().filter((node) => node.props.testID === testID);
const pressable = (testID) => {
  const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
  return found[found.length - 1];
};
async function press(testID) {
  await act(async () => { pressable(testID).props.onPress(); });
  await flush();
}
async function addTech(text) {
  const [input] = byTestId('profile-tech-input');
  await act(async () => { input.props.onChangeText(text); });
  await press('profile-tech-add');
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

/**
 * What Maestro can match per element on each platform (its text, hintText and accessibilityText
 * attributes):
 * - Android (UiAutomator dump): every view; a TextView's text plus its content description
 *   (accessibilityLabel), a View's content description.
 * - iOS (XCUITest snapshot): only accessibility elements: an RN Text (accessible by default) not
 *   inside another accessible element, or a view with accessible=true (Pressable); never one hidden
 *   with accessibilityElementsHidden. Its only text is its label: the accessibilityLabel if set,
 *   else the text it renders.
 */
function maestroTexts() {
  const android = [];
  const ios = [];
  hostNodes().forEach((node) => {
    const { accessibilityLabel, placeholder } = node.props;
    const text = node.type === 'Text' ? renderedText(node) : '';
    [text, accessibilityLabel, placeholder].filter(Boolean).forEach((value) => android.push(value));
    if (hiddenOnIos(node)) return;
    const isElement = (node.type === 'Text' && !insideAccessibleAncestor(node)) || node.props.accessible === true;
    if (!isElement) return;
    const label = accessibilityLabel != null ? accessibilityLabel : renderedText(node);
    if (label) ios.push(label);
    if (placeholder) ios.push(placeholder);
  });
  return { android, ios };
}

/** Maestro's text match: the whole string matches the regex, or equals it. */
const maestroMatches = (pattern, value) => new RegExp(`^(?:${pattern})$`, 's').test(value) || pattern === value;

/** The plain `- assertVisible: "<text>"` steps of flow 09, in order. */
function flowTextAssertions() {
  return fs.readFileSync(FLOW_09, 'utf8')
    .split('\n')
    .map((line) => /^\s*-\s*assertVisible:\s*"(.*)"\s*$/.exec(line))
    .filter(Boolean)
    .map((match) => match[1]);
}

describe('spec 14 PR 1 review: "Meu perfil"', () => {
  let warn;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    Location.requestForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    AppState.addEventListener.mockImplementation(() => ({ remove: jest.fn() }));
    AccessibilityInfo.announceForAccessibilityWithOptions.mockReset();
    AccessibilityInfo.sendAccessibilityEvent.mockReset();
    getToken.mockReturnValue('token-1');
    requests = [];
    installBackend({
      'GET /devs/me': () => NO_PROFILE,
      'POST /devs': () => [200, {}],
    });
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  describe('QA-MP1-1: Maestro flow 09 text assertions match on iOS too', () => {
    it('every text flow 09 asserts on the "Meu perfil" form that Android shows is exposed the same way on iOS', async () => {
      const asserted = flowTextAssertions();
      const locationAssertion = (pattern) => pattern.includes('Sua posição atual');
      expect(asserted.some(locationAssertion)).toBe(true);

      // The registration form with the device position, then after adding "ReactJS" (flow 09's
      // steps before "Salvar").
      await mount();
      const before = maestroTexts();
      await addTech('ReactJS');
      const after = maestroTexts();

      const onAndroid = (pattern) => [...before.android, ...after.android].some((value) => maestroMatches(pattern, value));
      const onIos = (pattern) => [...before.ios, ...after.ios].some((value) => maestroMatches(pattern, value));
      const formAssertions = asserted.filter(onAndroid);
      expect(formAssertions.some(locationAssertion)).toBe(true);
      expect(formAssertions).toEqual(expect.arrayContaining(['0 de 30 techs', 'Remover ReactJS', '1 de 30 techs']));

      const failOnIos = formAssertions.filter((pattern) => !onIos(pattern));
      // Fails today with ['Sua posição atual.*']: iOS exposes profile-location-value only as its
      // label "Localização: Sua posição atual: -23.5505, -46.6333".
      expect(failOnIos).toEqual([]);
    });
  });

  describe('QA-MP1-3: the location validation message once a location is selected', () => {
    it('"Defina sua localização antes de salvar." goes away when the position read in flight arrives', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      await mount();
      await addTech('ReactJS');
      expect(byTestId('profile-location-loading')).toHaveLength(1);

      // Salvar before the first fix: nothing is sent, the message says to set a location (AC-10).
      await press('profile-save');
      expect(requests.filter((request) => request.key !== 'GET /devs/me')).toEqual([]);
      expect(renderedText(byTestId('profile-location-error')[0])).toContain('Defina sua localização antes de salvar.');

      // The position arrives and is selected.
      read.resolve(POSITION);
      await flush();
      expect(renderedText(byTestId('profile-location-value')[0])).toBe('Sua posição atual: -23.5505, -46.6333');

      // A location is defined now: the screen must not still ask for one.
      const errors = byTestId('profile-location-error').map(renderedText);
      expect(errors.join(' ')).not.toContain('Defina sua localização antes de salvar.');
    });
  });

  describe('QA-MP1-4: the duplicate message names only techs that are in the list', () => {
    const LONG = 'x'.repeat(51);

    it('a repeated over-long part is not reported as "already in the list"', () => {
      const result = addTechs(['ReactJS'], `${LONG}, ${LONG}`);
      expect(result.techs).toEqual(['ReactJS']);
      expect(result.remaining).toBe(LONG);
      expect(result.error).toContain('Cada tech pode ter no máximo 50 caracteres.');
      // LONG was refused, it is not a chip: "LONG já está na lista." is false.
      expect(result.error).not.toContain(`${LONG} já está na lista.`);
      expect(result.announcement).not.toContain(`${LONG} já está na lista.`);
    });

    it('a repeated part over the limit is not reported as "already in the list"', () => {
      const chips = Array.from({ length: MAX_TECHS - 1 }, (_, index) => `t${index}`);
      const result = addTechs(chips, 'A, B, B');
      expect(result.techs).toEqual([...chips, 'A']);
      expect(result.remaining).toBe('B');
      expect(result.error).toContain('Informe no máximo 30 techs.');
      // B stays in the field, it is not a chip.
      expect(result.error).not.toContain('B já está na lista.');
      expect(result.announcement).not.toContain('B já está na lista.');
    });
  });
});
