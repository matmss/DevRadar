const {
  allowedOrigins, isOriginAllowed, isOwnOrigin, socketCorsOptions, createSocketCorsOptions,
} = require('../../../dev/backend/src/config/cors');

describe('CORS config', () => {
  const original = process.env.CORS_ORIGINS;
  afterEach(() => {
    if (original === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = original;
  });

  it('defaults to the local web (localhost and the 127.0.0.1 origin Vite prints) and Expo web dev servers', () => {
    delete process.env.CORS_ORIGINS;
    expect(allowedOrigins()).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:8081']);
  });

  it('reads a trimmed, comma-separated CORS_ORIGINS', () => {
    process.env.CORS_ORIGINS = ' https://devradar.app , https://www.devradar.app ,';
    expect(allowedOrigins()).toEqual(['https://devradar.app', 'https://www.devradar.app']);
    expect(isOriginAllowed('https://devradar.app')).toBe(true);
    expect(isOriginAllowed('http://localhost:3000')).toBe(false);
  });

  it('allows requests with no Origin header (native clients)', () => {
    expect(isOriginAllowed(undefined)).toBe(true);
  });

  it('matches origins exactly (no prefix or suffix tricks)', () => {
    delete process.env.CORS_ORIGINS;
    expect(isOriginAllowed('http://localhost:3000.evil.example')).toBe(false);
    expect(isOriginAllowed('http://localhost:30001')).toBe(false);
    expect(isOriginAllowed('https://localhost:3000')).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1:30001')).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1:3000.evil.example')).toBe(false);
  });
});

// QA-MI2-1: React Native's WebSocket sends the origin of the URL it dials (the backend's own);
// the Socket.io check accepts exactly that, by the request's Host (or a trusted X-Forwarded-Host).
describe('the backend\'s own origin (Socket.io allowRequest)', () => {
  const originalProxy = process.env.TRUST_PROXY;
  afterEach(() => {
    if (originalProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = originalProxy;
  });
  const req = (origin, host, forwarded) => ({
    headers: { origin, host, ...(forwarded === undefined ? {} : { 'x-forwarded-host': forwarded }) },
  });
  const allowRequest = (request) => new Promise((resolve) => {
    socketCorsOptions.allowRequest(request, (err, ok) => resolve(ok));
  });

  it.each([
    ['http://127.0.0.1:3334', '127.0.0.1:3334'],
    ['https://api.devradar.example', 'api.devradar.example'],
    ['https://api.devradar.example:443', 'api.devradar.example'],
    ['http://api.devradar.example', 'api.devradar.example:80'],
    ['https://API.devradar.example', 'api.devradar.example'],
    ['http://[::1]:3333', '[::1]:3333'],
  ])('accepts Origin %s for Host %s', (origin, host) => {
    delete process.env.TRUST_PROXY;
    expect(isOwnOrigin(req(origin, host))).toBe(true);
  });

  it.each([
    ['http://127.0.0.1:9999', '127.0.0.1:3334'],
    ['https://evil.example', 'api.devradar.example'],
    ['https://api.devradar.example.evil.example', 'api.devradar.example'],
    ['http://api.devradar.example', 'api.devradar.example:8080'],
    ['null', 'api.devradar.example'],
    ['https://api.devradar.example/', 'api.devradar.example'],
    ['https://api.devradar.example/path', 'api.devradar.example'],
    ['https://user@api.devradar.example', 'api.devradar.example'],
    ['ws://api.devradar.example', 'api.devradar.example'],
    ['https://api.devradar.example', 'api.devradar.example@evil.example'],
    ['https://api.devradar.example', undefined],
    [undefined, 'api.devradar.example'],
  ])('refuses Origin %s for Host %s', (origin, host) => {
    delete process.env.TRUST_PROXY;
    expect(isOwnOrigin(req(origin, host))).toBe(false);
  });

  it('uses the first X-Forwarded-Host only when the trust function trusts the peer, as Express req.host does', () => {
    const behindProxy = {
      ...req('https://api.devradar.example', 'backend:3333', 'api.devradar.example, other.example'),
      socket: { remoteAddress: '10.0.0.5' },
    };
    expect(isOwnOrigin(behindProxy)).toBe(false); // default: no proxy trusted
    expect(isOwnOrigin(behindProxy, () => false)).toBe(false);
    const seen = [];
    expect(isOwnOrigin(behindProxy, (address, hop) => { seen.push([address, hop]); return address === '10.0.0.5'; })).toBe(true);
    expect(seen).toEqual([['10.0.0.5', 0]]);
    // From an untrusted peer the header is ignored, and Host decides.
    const direct = { ...behindProxy, socket: { remoteAddress: '203.0.113.9' } };
    expect(isOwnOrigin(direct, (address) => address === '10.0.0.5')).toBe(false);
    // Trusted: X-Forwarded-Host replaces Host (Express req.host), its first entry only.
    expect(isOwnOrigin(req('https://backend:3333', 'backend:3333', 'api.devradar.example'), () => true)).toBe(false);
    expect(isOwnOrigin(req('https://api.devradar.example', 'backend:3333', 'evil.example, api.devradar.example'), () => true)).toBe(false);
  });

  it('documents that the scheme only picks the default port (an http Origin matches a TLS host)', () => {
    expect(isOwnOrigin(req('http://api.devradar.example', 'api.devradar.example'))).toBe(true);
    expect(isOwnOrigin(req('http://api.devradar.example:443', 'api.devradar.example:443'))).toBe(true);
  });

  it('createSocketCorsOptions binds the trust function; the default ignores X-Forwarded-Host', async () => {
    const proxied = req('https://api.devradar.example', 'backend:3333', 'api.devradar.example');
    const check = (options) => new Promise((resolve) => options.allowRequest(proxied, (err, ok) => resolve(ok)));
    expect(await check(socketCorsOptions)).toBe(false);
    expect(await check(createSocketCorsOptions(() => true))).toBe(true);
  });

  it('allowRequest accepts allowed and own origins and no Origin, and refuses foreign ones', async () => {
    delete process.env.CORS_ORIGINS;
    delete process.env.TRUST_PROXY;
    expect(await allowRequest(req(undefined, 'api.devradar.example'))).toBe(true);
    expect(await allowRequest(req('http://localhost:3000', 'api.devradar.example'))).toBe(true);
    expect(await allowRequest(req('https://api.devradar.example', 'api.devradar.example'))).toBe(true);
    expect(await allowRequest(req('https://evil.example', 'api.devradar.example'))).toBe(false);
  });

  it('leaves the Express CORS check (browser HTTP requests) unchanged', () => {
    delete process.env.CORS_ORIGINS;
    expect(isOriginAllowed('https://api.devradar.example')).toBe(false);
  });
});
