// SPDX-License-Identifier: AGPL-3.0-only

import express from 'express';
import {
  buildAckSignaturePayload, buildBlobSignaturePayload, buildEnvelopeSignaturePayload,
  buildGroupEnvelopeSignaturePayload, buildGroupMembersSignaturePayload, buildGroupAdminDelegationPayload, buildOwnerGroupMembersV2SignaturePayload, buildDelegatedGroupMembersSignaturePayload,
  normalizePeerIdList, parseBase64, uploadKey, verifyEd25519Signature,
} from './relay-validation.js';
import { createRelayLifecycle, MAX_MESSAGE_TTL_SECONDS } from './relay-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { protocolEvent } from './observability/protocol-events.js';
import { registerRelayMetaRoutes } from './relay-meta-routes.js';
import { registerRelayDataRoutes } from './relay-data-routes.js';
import { sourceInfo } from './source-info.js';
import { RelayGroupMembershipStore, RelayRollbackMembershipStore, ROSTER_SWEEP_LIMIT } from './relay-roster-storage.js';
import { RosterStorageError } from './relay-roster-snapshot.js';
import {
  RelayAckTombstoneStore,
  RelayBlobStore,
  RelayBlobUploadStore,
  RelayMessageStore,
} from './relay-storage.js';

const app = express();
app.use(express.json({ limit: process.env.RELAY_BODY_LIMIT || '20mb' }));
const sourceMetadata = sourceInfo();

const PORT = process.env.PORT || 4000;
const TTL_SECONDS = Number.parseInt(process.env.RELAY_TTL_SECONDS || '86400', 10);
const maxMessageTtlSeconds = Number(process.env.RELAY_MAX_MESSAGE_TTL_SECONDS ?? MAX_MESSAGE_TTL_SECONDS);
if (!Number.isSafeInteger(maxMessageTtlSeconds) || maxMessageTtlSeconds < 1 || maxMessageTtlSeconds > MAX_MESSAGE_TTL_SECONDS) {
  throw new Error('invalid RELAY_MAX_MESSAGE_TTL_SECONDS');
}
const UPLOAD_TTL_SECONDS = Number.parseInt(process.env.RELAY_UPLOAD_TTL_SECONDS || '21600', 10);
const ACK_TOMBSTONE_TTL_SECONDS = Number.parseInt(
  process.env.RELAY_ACK_TOMBSTONE_TTL_SECONDS || String(TTL_SECONDS),
  10,
);
const GROUP_MEMBERSHIP_TTL_SECONDS = Number.parseInt(
  process.env.RELAY_GROUP_MEMBERSHIP_TTL_SECONDS || '2592000',
  10,
);
const GROUP_MEMBERSHIP_EXPIRED_TOMBSTONE_TTL_SECONDS = Number.parseInt(
  process.env.RELAY_GROUP_MEMBERSHIP_EXPIRED_TOMBSTONE_TTL_SECONDS
    || String(GROUP_MEMBERSHIP_TTL_SECONDS),
  10,
);
const RELAY_DATA_DIR = process.env.RELAY_DATA_DIR || 'data/relay';
if (!(TTL_SECONDS > 0 && Number.isSafeInteger(TTL_SECONDS * 1000)) ||
    ![ACK_TOMBSTONE_TTL_SECONDS, GROUP_MEMBERSHIP_TTL_SECONDS, GROUP_MEMBERSHIP_EXPIRED_TOMBSTONE_TTL_SECONDS]
      .every((ttl) => ttl > 0 && Number.isSafeInteger(ttl * 1000 + Date.now()))) {
  throw new Error('invalid relay retention configuration');
}

const restoreId = randomUUID();
protocolEvent('relay', 'restore', 'started', 'loading_retention', restoreId);
function loadRetentionStore(Store) {
  try {
    return new Store(RELAY_DATA_DIR);
  } catch {
    protocolEvent('relay', 'restore', 'failed', 'retention_snapshot_unreadable', restoreId);
    throw new Error('retention_snapshot_unreadable');
  }
}
if (process.argv.length > 3 || (process.argv[2] !== undefined && process.argv[2] !== '--rollback-json')) {
  throw new Error('invalid Relay startup argument');
}
const MembershipStore = process.argv[2] === '--rollback-json' ? RelayRollbackMembershipStore : RelayGroupMembershipStore;
const groupMemberships = new MembershipStore(RELAY_DATA_DIR);
const store = loadRetentionStore(RelayMessageStore);
const blobs = new RelayBlobStore(RELAY_DATA_DIR); // blobId -> { blob, insertedAtMs }
const blobUploads = new RelayBlobUploadStore(RELAY_DATA_DIR); // uploadKey -> { meta, chunks: Map<int, Buffer>, insertedAtMs }
const acked = loadRetentionStore(RelayAckTombstoneStore);

const nowMs = () => Date.now();
const {
  signedExpiry, storeEnvelope, acknowledge, restoreRetention, pruneRecipient, pruneBlobs,
  pruneGroupMembership, pruneGroupMemberships, prunePersistentState,
} = createRelayLifecycle({
  store, blobs, blobUploads, groupMemberships, acked, nowMs,
  ttlSeconds: TTL_SECONDS, maxMessageTtlSeconds, uploadTtlSeconds: UPLOAD_TTL_SECONDS,
  ackTombstoneTtlSeconds: ACK_TOMBSTONE_TTL_SECONDS,
  groupMembershipTtlSeconds: GROUP_MEMBERSHIP_TTL_SECONDS,
  groupMembershipExpiredTombstoneTtlSeconds: GROUP_MEMBERSHIP_EXPIRED_TOMBSTONE_TTL_SECONDS,
});

try {
  restoreRetention(restoreId);
} catch {
  protocolEvent('relay', 'restore', 'failed', 'retention_migration_failed', restoreId);
  throw new Error('retention_migration_failed');
}
registerRelayMetaRoutes(app, { sourceMetadata, nowMs, maxMessageTtlSeconds, isReady: () => groupMemberships.ready });


registerRelayDataRoutes(app, { store, blobs, blobUploads, groupMemberships, nowMs, signedExpiry, storeEnvelope, acknowledge, pruneRecipient, pruneBlobs, pruneGroupMembership, uploadKey, normalizePeerIdList, parseBase64, buildEnvelopeSignaturePayload, buildGroupEnvelopeSignaturePayload, buildGroupMembersSignaturePayload, buildGroupAdminDelegationPayload, buildOwnerGroupMembersV2SignaturePayload, buildDelegatedGroupMembersSignaturePayload, buildBlobSignaturePayload, buildAckSignaturePayload, verifyEd25519Signature });

app.use((error, _req, res, next) => {
  if (!(error instanceof RosterStorageError)) return next(error);
  protocolEvent('relay', 'request', 'failed', error.reason, res.locals.retentionOperation, 'relay_roster_storage');
  return res.status(503).json({ error: 'membership persistence unavailable' });
});

const initialSweep = prunePersistentState();
const server = app.listen(PORT, () => {
  console.log(`[relay] listening on :${PORT}`);
});

let drainTimer;
let drainId;
function emitDrain(result, reason) {
  protocolEvent('relay', 'sweep', result, reason, drainId, 'relay_roster_storage');
}

function scheduleRosterDrain(count) {
  if (MembershipStore !== RelayGroupMembershipStore || drainTimer) return;
  if (count < ROSTER_SWEEP_LIMIT) {
    if (drainId) {
      emitDrain('ok', 'roster_gc_drained');
      drainId = undefined;
    }
    return;
  }
  if (!drainId) {
    drainId = randomUUID();
    emitDrain('started', 'roster_gc_backlog');
  }
  drainTimer = setTimeout(() => {
    drainTimer = undefined;
    runSweep(pruneGroupMemberships);
  }, 250).unref();
}

function runSweep(sweep) {
  try {
    scheduleRosterDrain(sweep());
  } catch (error) {
    protocolEvent('relay', 'sweep', 'failed',
      error instanceof RosterStorageError ? error.reason : 'retention_sweep_unavailable',
      drainId, 'relay_roster_storage');
    drainId = undefined;
  }
}
scheduleRosterDrain(initialSweep);
const pruneTimer = setInterval(() => runSweep(prunePersistentState), 60_000).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(pruneTimer);
    clearTimeout(drainTimer);
    if (drainId) emitDrain('deferred', 'roster_gc_shutdown');
    server.close(() => groupMemberships.close());
  });
}
