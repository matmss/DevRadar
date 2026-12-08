// Detox's Jest globalSetup, plus the E2E backend (e2e-backend.js) for the whole run. The app under
// test must be an E2E build pointed at it (README "Mobile E2E sign-in").
const detoxGlobalSetup = require('detox/runners/jest/globalSetup');

const { startE2EBackend } = require('./e2e-backend');

module.exports = async function globalSetup(globalConfig, projectConfig) {
  await startE2EBackend();
  await detoxGlobalSetup(globalConfig, projectConfig);
};
