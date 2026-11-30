// Steps for features/web-eslint-review.feature (QA review of chore/web-eslint: App.jsx resets the
// profile state during render instead of in an effect when the session changes).
const { createBdd } = require('playwright-bdd');
const { expect } = require('@playwright/test');
const { harnessSessionToken } = require('../support/auth-fixtures');

const { Given, When, Then } = createBdd();

const SESSION_TOKEN_KEY = 'devradar.session_token';

// Per browser context (one per scenario): console errors and uncaught errors of the first tab.
const reactErrors = new WeakMap();

// Installed in the page. Two records:
// - __qaFrames: a snapshot of the live DOM per MutationObserver callback.
// - __qaStale: every element added or removed after the session-check screen ("Carregando...")
//   appeared that is, or holds, the update form or a form status/error. While that screen shows,
//   the whole sidebar is unmounted, so any such element afterwards was rendered for the new
//   session. Snapshots alone are not enough: React's scheduler runs a commit and the passive
//   effects after it (plus their re-render) in one task, so a committed stale render is already
//   gone when the observer's callback reads the live DOM. Detached nodes in removedNodes keep
//   their subtree, so the records still show it.
function installRecorder() {
  const STALE_BUTTONS = ['Atualizar', 'Excluir meu perfil'];
  const staleIn = (node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const all = [node, ...node.querySelectorAll('*')];
    const button = all.find((el) => el.tagName === 'BUTTON' && STALE_BUTTONS.includes(el.textContent.trim()));
    if (button) return `button "${button.textContent.trim()}"`;
    const message = all.find((el) => ['status', 'alert'].includes(el.getAttribute('role')));
    if (message) return `${message.getAttribute('role')} "${message.textContent}"`;
    return null;
  };
  window.__qaStale = [];
  window.__qaSawSessionCheck = false;
  const snapshot = () => {
    const user = document.querySelector('[data-testid="signed-in-username"]');
    const techs = document.getElementById('techs');
    const status = document.querySelector('[role="status"]');
    const alert = document.querySelector('[role="alert"]');
    const buttons = [...document.querySelectorAll('button')].map((button) => button.textContent.trim());
    return {
      user: user ? user.textContent : null,
      techs: techs ? techs.value : null,
      status: status ? status.textContent : null,
      alert: alert ? alert.textContent : null,
      updateMode: buttons.includes('Atualizar') || buttons.includes('Excluir meu perfil'),
    };
  };
  window.__qaFrames = [snapshot()];
  new MutationObserver((records) => {
    for (const record of records) {
      if (window.__qaSawSessionCheck) {
        for (const [change, nodes] of [['removed', record.removedNodes], ['added', record.addedNodes]]) {
          for (const node of nodes) {
            const stale = staleIn(node);
            if (stale) window.__qaStale.push(`${change} ${stale}`);
          }
        }
      }
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && (node.matches('.app-loading') || node.querySelector('.app-loading'))) {
          window.__qaSawSessionCheck = true;
        }
      }
    }
    window.__qaFrames.push(snapshot());
  }).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
}

Given('the first tab records every state it shows', async function ({ page, context }) {
  const errors = [];
  reactErrors.set(context, errors);
  page.on('console', (message) => {
    // Chromium logs every 4xx answer as "Failed to load resource" (here alice's expected
    // GET /devs/me 404 dev_not_found); React's own errors ("Too many re-renders", "Maximum update
    // depth exceeded", warnings) are what this step is after.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.evaluate(installRecorder);
});

When('another tab stores a session for {string} without signing out first', async function ({ context }, login) {
  const tab = await context.newPage();
  // A blank page of the app's origin: localStorage is shared, and the `storage` event fires in
  // the first tab only. No app instance runs here.
  await tab.goto('/robots.txt');
  await tab.evaluate(([key, value]) => window.localStorage.setItem(key, value), [SESSION_TOKEN_KEY, harnessSessionToken(login)]);
  await tab.close();
});

Then(
  'the first tab should eventually show {string} with an empty registration form and no status',
  async function ({ page }, login) {
    await page.bringToFront();
    await expect(page.getByTestId('signed-in-username')).toHaveText(login);
    await expect(page.getByRole('button', { name: 'Salvar' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Atualizar' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Excluir meu perfil' })).toHaveCount(0);
    await expect(page.getByLabel('Tecnologias')).toHaveValue('');
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
);

Then("the first tab should never have shown {string} with gaearon's profile or notice", async function ({ page }, login) {
  const frames = await page.evaluate(() => window.__qaFrames);
  const asNewUser = frames.filter((frame) => frame.user === login);
  expect(asNewUser.length, `the recorder saw no frame for "${login}"`).toBeGreaterThan(0);
  const stale = asNewUser.filter(
    (frame) => frame.updateMode || frame.status !== null || frame.alert !== null || (frame.techs !== null && frame.techs !== '')
  );
  expect(stale, `frames showing "${login}" with the previous user's state`).toEqual([]);
  const { sawSessionCheck, staleNodes } = await page.evaluate(() => ({
    sawSessionCheck: window.__qaSawSessionCheck,
    staleNodes: window.__qaStale,
  }));
  expect(sawSessionCheck, 'the first tab never showed the session check ("Carregando...")').toBe(true);
  expect(staleNodes, `elements rendered for "${login}" with the previous user's profile or notice`).toEqual([]);
});

Then('the first tab should have logged no React errors', async function ({ context }) {
  expect(reactErrors.get(context)).toEqual([]);
});
