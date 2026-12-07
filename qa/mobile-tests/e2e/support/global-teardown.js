const detoxGlobalTeardown = require('detox/runners/jest/globalTeardown');

const { stopE2EBackend } = require('./e2e-backend');

module.exports = async function globalTeardown(globalConfig, projectConfig) {
  try {
    await detoxGlobalTeardown(globalConfig, projectConfig);
  } finally {
    await stopE2EBackend();
  }
};
