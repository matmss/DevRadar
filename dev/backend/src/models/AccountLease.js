// The `account_leases` collection: one document per GitHub account whose profile write is running
// on some backend instance right now (multi-instance PR3, utils/accountLeases.js). It is the
// cross-instance half of the per-account write lock; each instance's local queue
// (utils/keyedQueue.js) is the other half.
//   _id        the write queue key, `github_id:<id>` (services/devOwnership.js accountKey).
//   owner      a random token per acquisition (never a request value, never a session token):
//              renew and release match it, so a holder never extends or frees a lease someone
//              else took over.
//   expiresAt  set by MongoDB's clock ($$NOW + lease length) at acquire and at every renewal. A
//              lease whose expiresAt has passed (by $$NOW), or is no date at all, is free.
// The TTL index only cleans up leases nobody released (a crashed holder); it is not what makes a
// lease expire (the TTL monitor runs about once a minute).
//
// The lock reads and writes through the driver (`AccountLease.collection`): its update pipelines
// need $$NOW and $literal, which Mongoose casting does not handle. This schema declares the
// collection and its index (built at startup by index.js, like the others).
const mongoose = require('mongoose');

const AccountLeaseSchema = new mongoose.Schema(
  {
    _id: String,
    owner: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'account_leases', versionKey: false }
);

// Cleanup only (see above). expireAfterSeconds 0: removed once expiresAt has passed.
AccountLeaseSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('AccountLease', AccountLeaseSchema);
