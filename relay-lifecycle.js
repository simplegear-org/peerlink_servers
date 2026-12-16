// SPDX-License-Identifier: AGPL-3.0-only

import { protocolEvent } from './observability/protocol-events.js';
import { envelopeKey } from './relay-validation.js';

export const MAX_MESSAGE_TTL_SECONDS = 2592000;
export const MAX_FUTURE_SKEW_MS = 120000;

export function createRelayLifecycle({
  store, blobs, blobUploads, groupMemberships, acked, nowMs,
  ttlSeconds, maxMessageTtlSeconds, uploadTtlSeconds, ackTombstoneTtlSeconds,
  groupMembershipTtlSeconds, groupMembershipExpiredTombstoneTtlSeconds,
}) {
  function signedExpiry(ts, ttl, operationId) {
    const now = nowMs();
    let reason;
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > maxMessageTtlSeconds) reason = 'invalid_ttl';
    else if (!Number.isSafeInteger(ts) || ts > now + MAX_FUTURE_SKEW_MS) reason = 'invalid_timestamp';
    else if (ts + ttl * 1000 <= now) reason = 'envelope_expired';
    if (reason) {
      protocolEvent('relay', 'validation', 'failed', reason, operationId);
      return null;
    }
    return ts + ttl * 1000;
  }

  function pruneRecipient(recipientId, operationId) {
    const list = store.get(recipientId);
    if (!list || list.length === 0) return;
    const now = nowMs();
    const filtered = list.filter(item => {
      if (item.expiresAtMs <= now) return false;
      return !(acked.get(envelopeKey(recipientId, item.envelope.id))?.expiresAtMs > now);
    });
    if (filtered.length === list.length) return;
    if (filtered.length === 0) store.delete(recipientId);
    else store.set(recipientId, filtered);
    protocolEvent('relay', 'prune', 'ok', 'expired_or_acknowledged', operationId);
  }

  function storeEnvelope(envelope, expiresAtMs, operationId) {
    const { to, id } = envelope;
    const tombstone = acked.get(envelopeKey(to, id));
    if (tombstone && tombstone.expiresAtMs > nowMs()) {
      protocolEvent('relay', 'store', 'skipped', 'ack_tombstone_hit', operationId);
      return false;
    }
    pruneRecipient(to, operationId);
    const list = store.get(to) || [];
    if (list.some(item => item.envelope.id === id)) {
      protocolEvent('relay', 'store', 'skipped', 'duplicate_store', operationId);
      return false;
    }
    store.set(to, [...list, { envelope, expiresAtMs, insertedAtMs: nowMs() }]);
    protocolEvent('relay', 'store', 'ok', 'signed_expiry_saved', operationId);
    return true;
  }

  // ACK can arrive on a replica before the same signed STORE. With no local
  // envelope, cover the wire maximum even if the admission limit later rises.
  const unknownAckWindowMs = MAX_MESSAGE_TTL_SECONDS * 1000 + MAX_FUTURE_SKEW_MS;
  function acknowledge(to, id, ackTs, operationId) {
    const key = envelopeKey(to, id);
    const now = nowMs();
    const list = store.get(to) || [];
    const message = list.find(item => item.envelope.id === id);
    if (!(acked.get(key)?.expiresAtMs > now)) {
      // Replaying an aged ACK on an empty replica must not restart its window.
      const unknownOrigin = Math.min(now, ackTs + MAX_FUTURE_SKEW_MS);
      const expiry = message ? Math.max(message.expiresAtMs, now + ackTombstoneTtlSeconds * 1000) :
        unknownOrigin + Math.max(unknownAckWindowMs, ackTombstoneTtlSeconds * 1000);
      if (!message && expiry <= now) {
        protocolEvent('relay', 'ack', 'skipped', 'ack_window_expired', operationId);
        return true;
      }
      if (acked.size >= 100000) pruneAckTombstones();
      if (!acked.has(key) && acked.size >= 100000) {
        protocolEvent('relay', 'ack', 'failed', 'tombstone_capacity', operationId);
        return false;
      }
      acked.set(key, {
        recipient: to, messageId: id, ackedAtMs: now, retentionVersion: 1,
        expiresAtMs: expiry,
      });
    }
    if (message) {
      const filtered = list.filter(item => item.envelope.id !== id);
      if (filtered.length) store.set(to, filtered);
      else store.delete(to);
    }
    protocolEvent('relay', 'ack', 'ok', message ? 'ack_removed_envelope' : 'ack_without_envelope', operationId);
    return true;
  }

  function restoreRetention(operationId) {
    const now = nowMs();
    acked.rewriteEntries((_key, value) => {
      const expiry = value.retentionVersion === 1 ? value.expiresAtMs :
        Math.max(value.expiresAtMs ?? value.ackedAtMs + ackTombstoneTtlSeconds * 1000,
          value.ackedAtMs + unknownAckWindowMs);
      if (expiry <= now) return null;
      return value.retentionVersion === 1 ? value : { ...value, retentionVersion: 1, expiresAtMs: expiry };
    });
    store.rewriteEntries((to, list) => {
      const restored = [];
      let changed = false;
      for (const item of list) {
        const { envelope, insertedAtMs } = item;
        let expiry = item.expiresAtMs;
        if (expiry === undefined) {
          changed = true;
          expiry = insertedAtMs + ttlSeconds * 1000;
          if (envelope.ttl !== undefined) {
            const valid = Number.isSafeInteger(envelope.ts) && Number.isSafeInteger(envelope.ttl) &&
              envelope.ttl > 0 && envelope.ttl <= MAX_MESSAGE_TTL_SECONDS &&
              envelope.ts <= insertedAtMs + MAX_FUTURE_SKEW_MS;
            expiry = valid && expiry > now ? envelope.ts + envelope.ttl * 1000 : 0;
          }
        }
        if (!Number.isSafeInteger(expiry)) throw new Error('invalid persisted expiry');
        if (expiry <= now || acked.has(envelopeKey(to, envelope.id))) {
          changed = true;
          continue;
        }
        restored.push(item.expiresAtMs === expiry ? item : { ...item, expiresAtMs: expiry });
      }
      return changed ? (restored.length ? restored : null) : list;
    });
    protocolEvent('relay', 'restore', 'ok', 'retention_restored', operationId);
  }

  function pruneBlobs() {
    const now = nowMs();
    for (const [blobId, item] of blobs.entries()) {
      if (now >= item.insertedAtMs + (Number.isFinite(item.blob.ttl) ? item.blob.ttl : ttlSeconds) * 1000) blobs.delete(blobId);
    }
  }

  function pruneUploads() {
    const cutoff = nowMs() - uploadTtlSeconds * 1000;
    for (const [key, item] of blobUploads.entries()) if (item.insertedAtMs < cutoff) blobUploads.delete(key);
  }

  function pruneAckTombstones() {
    const now = nowMs();
    acked.rewriteEntries((_key, tombstone) => tombstone.expiresAtMs <= now ? null : tombstone);
  }

  function pruneMembership(membership, now) {
    const previousWrites = membership.recentRosterWrites;
    const liveWrites = previousWrites?.some(({ expiresAtMs }) => expiresAtMs <= now)
      ? previousWrites.filter(({ expiresAtMs }) => expiresAtMs > now)
      : previousWrites;
    if (Number.isFinite(membership.expiredAtMs)) {
      if (membership.expiredAtMs < now - groupMembershipExpiredTombstoneTtlSeconds * 1000 &&
          !liveWrites?.length) return null;
    } else if (!Number.isFinite(membership.updatedAtMs) ||
        membership.updatedAtMs < now - groupMembershipTtlSeconds * 1000) {
      const { ownerPeerId, ownerSigningKey, ownerDelegationVersion, ownerGrantScope, lastRosterWrite } = membership;
      return ownerSigningKey
        ? { expiredAtMs: now, ownerPeerId, ownerSigningKey, ownerDelegationVersion, ownerGrantScope,
          lastRosterWrite, recentRosterWrites: liveWrites }
        : { expiredAtMs: now };
    }
    return liveWrites === previousWrites ? membership : { ...membership, recentRosterWrites: liveWrites };
  }

  function pruneGroupMembership(groupId) {
    const existing = groupMemberships.get(groupId);
    if (!existing) return;
    const current = pruneMembership(existing, nowMs());
    if (current === null) groupMemberships.delete(groupId);
    else if (current !== existing) groupMemberships.set(groupId, current);
    return current ?? undefined;
  }

  function pruneGroupMemberships() {
    const now = nowMs();
    return groupMemberships.sweep(now, now - groupMembershipTtlSeconds * 1000 - 1,
      now - groupMembershipExpiredTombstoneTtlSeconds * 1000 - 1, pruneMembership);
  }

  function prunePersistentState() {
    for (const recipient of store.keys()) pruneRecipient(recipient);
    pruneBlobs(); pruneUploads(); pruneAckTombstones();
    const rosterCount = pruneGroupMemberships();
    groupMemberships.checkpoint();
    return rosterCount;
  }

  return { signedExpiry, storeEnvelope, acknowledge, restoreRetention, pruneRecipient, pruneBlobs,
    pruneUploads, pruneAckTombstones, pruneGroupMembership, pruneGroupMemberships, prunePersistentState };
}
