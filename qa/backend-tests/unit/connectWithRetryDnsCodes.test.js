// QA re-check of the startup MongoDB retry (spec 10, after dc0d481): which node:dns codes are
// retried.
//
// QA-F5-3  dc0d481 retries every code node:dns exports, for an error from any source. Several of
//          them do not mean "the DNS is unavailable right now" but "this request can never work":
//          EBADNAME (a misformatted domain name, e.g. `mongodb+srv://...@cluster0..example.net`,
//          which the driver's URI parser accepts and c-ares then rejects without any query),
//          EBADFLAGS, EBADFAMILY, EBADHINTS, EBADSTR, EBADQUERY (a malformed request), and
//          ENOTINITIALIZED, ENOMEM, EFILE, EDESTRUCTION (this process's resolver is broken; no
//          server was asked). EFORMERR and ENOTIMP (a server's answer) are left to the PO. Spec rule 2 and the
//          user's decision 4 say a malformed URI is fatal (one line, exit 1); at 37bf7cc EBADNAME
//          was. Now it retries forever. (Shown end to end in features/startup-retry-review.feature.)
const { Resolver } = require('dns').promises;
const {
  connectWithRetry,
  isTransientConnectError,
} = require('../../../dev/backend/src/utils/connectWithRetry');

/** Node's own error for an SRV lookup of a misformatted name: no DNS server is ever asked. */
async function realBadNameError() {
  const resolver = new Resolver({ timeout: 100, tries: 1 });
  resolver.setServers(['127.0.0.1:9']); // never reached: c-ares rejects the name first
  try {
    await resolver.resolve('_mongodb._tcp.cluster0..example.net', 'SRV');
  } catch (err) {
    return err;
  }
  throw new Error('the lookup of a misformatted name succeeded');
}

describe('QA-F5-3: a misformatted mongodb+srv:// host name is a malformed URI: fatal, not retried', () => {
  it('the real Node error is EBADNAME from querySrv', async () => {
    const err = await realBadNameError();
    expect(err.code).toBe('EBADNAME');
    expect(err.syscall).toBe('querySrv');
  });

  it('is not classified transient', async () => {
    expect(isTransientConnectError(await realBadNameError())).toBe(false);
  });

  it('gets the one fatal line and no second attempt', async () => {
    const err = await realBadNameError();
    const lines = [];
    const log = { log: (s) => lines.push(['log', s]), warn: (s) => lines.push(['warn', s]), error: (s) => lines.push(['error', s]) };
    let calls = 0;
    // Fails with the error once; a retry (the bug) gets a success, so the loop always ends.
    const connect = async () => { calls += 1; if (calls === 1) throw err; return {}; };
    const outcome = await connectWithRetry({ uri: 'mongodb+srv://cluster0..example.net/db', connect, log, sleep: async () => {} })
      .then((result) => result, (rejected) => rejected);
    expect(outcome).toBe(err);
    expect(calls).toBe(1);
    expect(lines).toEqual([
      ['error', 'MongoDB connection failed, not retrying (Error, code EBADNAME). Check MONGO_URI and the credentials.'],
    ]);
  });

  it.each([
    // The request itself is malformed (it can never succeed) ...
    'EBADNAME', 'EBADFLAGS', 'EBADFAMILY', 'EBADHINTS', 'EBADSTR', 'EBADQUERY',
    // ... or this process's resolver is broken (no DNS server was asked): unknown, so fatal (rule 2).
    'ENOTINITIALIZED', 'ENOMEM', 'EFILE', 'EDESTRUCTION',
  ])('a DNS error with code %s is not retried', (code) => {
    const err = Object.assign(new Error(`querySrv ${code} _mongodb._tcp.cluster0.example.net`), { code, syscall: 'querySrv' });
    expect(isTransientConnectError(err)).toBe(false);
  });
});
