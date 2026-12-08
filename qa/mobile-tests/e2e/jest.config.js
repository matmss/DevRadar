module.exports = {
  rootDir: '..',
  testMatch: ['<rootDir>/e2e/**/*.steps.js'],
  // Per scenario, launch included (a debug build's first launch waits for Metro's cold bundle).
  testTimeout: Number(process.env.DETOX_TEST_TIMEOUT_MS || 300000),
  maxWorkers: 1,
  // Detox's own setup/teardown, plus the E2E backend (real backend, ephemeral MongoDB).
  globalSetup: '<rootDir>/e2e/support/global-setup.js',
  globalTeardown: '<rootDir>/e2e/support/global-teardown.js',
  reporters: ['detox/runners/jest/reporter'],
  testEnvironment: 'detox/runners/jest/testEnvironment',
  verbose: true,
};
