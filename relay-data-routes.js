// SPDX-License-Identifier: AGPL-3.0-only

import { requireRequestFields, requireRequestObject } from './relay-request-validation.js';
import { createHash, randomUUID } from 'node:crypto';
import { protocolEvent } from './observability/protocol-events.js';
import { MAX_FUTURE_SKEW_MS, MAX_MESSAGE_TTL_SECONDS } from './relay-lifecycle.js';
import { MAX_LIVE_ROSTER_SIGNATURES, rosterHash, RosterStorageError } from './relay-roster-snapshot.js';

const LEGACY_ADMIN_GRANT_LIFETIME_MS = 999 * 86_400_000;

function adminGrantPolicy(grant) {
  return JSON.stringify([
    grant.version, grant.groupId, grant.adminPeerId, [...grant.permissions].sort(),
    grant.delegationVersion, [...grant.protectedPeerIds].sort(), grant.ownerSigningPub,
  ]);
}

export function registerRelayDataRoutes(app, dependencies) {
  const { store, blobs, blobUploads, groupMemberships, nowMs, signedExpiry, storeEnvelope, acknowledge, pruneRecipient, pruneBlobs, pruneGroupMembership, uploadKey, normalizePeerIdList, parseBase64, buildEnvelopeSignaturePayload, buildGroupEnvelopeSignaturePayload, buildGroupMembersSignaturePayload, buildGroupAdminDelegationPayload, buildOwnerGroupMembersV2SignaturePayload, buildDelegatedGroupMembersSignaturePayload, buildBlobSignaturePayload, buildAckSignaturePayload, verifyEd25519Signature } = dependencies;
  const retentionRoutes = ['/relay/store', '/relay/group/store', '/relay/ack', '/relay/fetch'];
  app.use(retentionRoutes, (_req, res, next) => {
    res.locals.retentionOperation = randomUUID();
    next();
  });
  app.post('/relay/store', (req, res) => {
    const body = req.body;
    if (!requireRequestObject(body, res)) return;
  
    const required = ['id', 'from', 'to', 'ts', 'ttl', 'payload', 'sig', 'signingPub'];
    if (!requireRequestFields(body, required, res)) return;
  
    const { id, from, to, ts, ttl, payload, sig, signingPub } = body;
    if (typeof id !== 'string' || typeof from !== 'string' || typeof to !== 'string') {
      return res.status(400).json({ error: 'invalid id/from/to' });
    }
    const operationId = res.locals.retentionOperation;
    const expiresAtMs = signedExpiry(ts, ttl, operationId);
    if (expiresAtMs === null) {
      return res.status(400).json({ error: 'invalid ts/ttl' });
    }
  
    const payloadBytes = parseBase64(payload);
    if (!payloadBytes) {
      return res.status(400).json({ error: 'invalid payload encoding' });
    }
  
    const signaturePayload = buildEnvelopeSignaturePayload({
      id,
      from,
      to,
      timestampMs: ts,
      ttlSeconds: ttl,
      payloadBytes,
    });
    const verified = verifyEd25519Signature({
      payloadBytes: signaturePayload,
      signatureB64: sig,
      signingPubB64: signingPub,
    });
    if (!verified) {
      return res.status(401).json({ error: 'invalid signature' });
    }
  
    const stored = storeEnvelope(body, expiresAtMs, operationId);
    res.json({ ok: true, stored, duplicate: !stored });
  });
  
  app.post('/relay/group/store', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
  
    const required = ['id', 'from', 'groupId', 'recipients', 'ts', 'ttl', 'payload', 'sig', 'signingPub'];
    for (const key of required) {
      if (!(key in body)) {
        return res.status(400).json({ error: `missing ${key}` });
      }
    }
  
    const { id, from, groupId, recipients, ts, ttl, payload, sig, signingPub } = body;
  
    if (typeof id !== 'string' || typeof from !== 'string' || typeof groupId !== 'string') {
      return res.status(400).json({ error: 'invalid id/from/groupId' });
    }
    if (!Array.isArray(recipients)) {
      return res.status(400).json({ error: 'invalid recipients' });
    }
    const operationId = res.locals.retentionOperation;
    const expiresAtMs = signedExpiry(ts, ttl, operationId);
    if (expiresAtMs === null) {
      return res.status(400).json({ error: 'invalid ts/ttl' });
    }
  
    const normalizedRecipients = [...new Set(
      recipients
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item !== from),
    )].sort();
  
    if (normalizedRecipients.length === 0) {
      return res.status(400).json({ error: 'empty recipients' });
    }
  
    const payloadBytes = parseBase64(payload);
    if (!payloadBytes) {
      return res.status(400).json({ error: 'invalid payload encoding' });
    }
  
    const signaturePayload = buildGroupEnvelopeSignaturePayload({
      id,
      from,
      groupId,
      recipients: normalizedRecipients,
      timestampMs: ts,
      ttlSeconds: ttl,
      payloadBytes,
    });
  
    const verified = verifyEd25519Signature({
      payloadBytes: signaturePayload,
      signatureB64: sig,
      signingPubB64: signingPub,
    });
    if (!verified) {
      return res.status(401).json({ error: 'invalid signature' });
    }
  
    const membership = pruneGroupMembership(groupId);
    if (membership?.expiredAtMs) {
      return res.status(409).json({ error: 'group membership expired; owner update required' });
    }
    if (membership) {
      if (!membership.memberPeerIds.has(from)) {
        return res.status(403).json({ error: 'sender is not a group member' });
      }
      const unauthorizedRecipients = normalizedRecipients.filter(
        (recipient) => !membership.memberPeerIds.has(recipient),
      );
      if (unauthorizedRecipients.length > 0) {
        return res.status(403).json({
          error: 'recipient is not a group member',
          unauthorizedRecipients,
        });
      }
    } else {
      const bootstrapMembers = new Set([from, ...normalizedRecipients]);
      groupMemberships.set(groupId, {
        ownerPeerId: from,
        memberPeerIds: bootstrapMembers,
        updatedAtMs: nowMs(),
        provisional: true,
      });
    }
  
    let storedCount = 0;
    let duplicateCount = 0;
  
    for (const recipient of normalizedRecipients) {
      const fanoutEnvelope = {
        id,
        from,
        to: recipient,
        groupId,
        recipients: normalizedRecipients,
        ts,
        ttl,
        payload,
        sig,
        signingPub,
      };
  
      if (storeEnvelope(fanoutEnvelope, expiresAtMs, operationId)) storedCount += 1;
      else duplicateCount += 1;
    }
  
    return res.json({
      ok: true,
      groupId,
      recipients: normalizedRecipients.length,
      stored: storedCount,
      duplicate: duplicateCount,
    });
  });
  
  app.post('/relay/group/members/update', (req, res) => {
    const operationId = randomUUID();
    res.locals.retentionOperation = operationId;
    const event = (stage, result, reason) =>
      protocolEvent('relay', stage, result, reason, operationId, 'relay_roster_legacy');
    const reject = (status, error, reason) => {
      event('decision', 'failed', reason);
      return res.status(status).json({ error });
    };
    event('admission', 'started', 'request_received');
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return reject(400, 'invalid body', 'invalid_wire');
    }
  
    const required = ['id', 'from', 'groupId', 'ownerPeerId', 'memberPeerIds', 'ts', 'ttl', 'sig', 'signingPub'];
    for (const key of required) {
      if (!(key in body)) {
        return reject(400, `missing ${key}`, 'invalid_wire');
      }
    }
  
    const { id, from, groupId, ownerPeerId, memberPeerIds, ts, ttl, sig, signingPub } = body;
    if (
      typeof id !== 'string' ||
      typeof from !== 'string' ||
      typeof groupId !== 'string' ||
      typeof ownerPeerId !== 'string'
    ) {
      return reject(400, 'invalid id/from/groupId/ownerPeerId', 'invalid_wire');
    }
    const now = nowMs();
    if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(ttl) || ttl < 1 ||
        ttl > MAX_MESSAGE_TTL_SECONDS || ts > now + MAX_FUTURE_SKEW_MS) {
      return reject(400, 'invalid ts/ttl', 'invalid_time_window');
    }
    if (ts + ttl * 1000 <= now) {
      return reject(400, 'invalid ts/ttl', 'request_expired');
    }
    const normalizedMembers = normalizePeerIdList(memberPeerIds);
    if (normalizedMembers.length === 0) {
      return reject(400, 'empty memberPeerIds', 'invalid_membership');
    }
    if (!normalizedMembers.includes(ownerPeerId)) {
      return reject(400, 'owner must be in memberPeerIds', 'invalid_membership');
    }
  
    const existing = pruneGroupMembership(groupId);
    if (existing?.ownerPeerId && existing.ownerPeerId !== ownerPeerId && !existing.provisional) {
      return reject(409, 'owner mismatch', 'owner_mismatch');
    }

    let validatedAdminDelegations = null;
    const grantPolicies = [];
    let ownerSigningKey = existing?.ownerSigningKey;
    let ownerDelegationVersion = existing?.ownerDelegationVersion;
    if (ownerDelegationVersion === undefined) {
      for (const grant of Object.values(existing?.adminDelegations ?? {})) {
        if (Number.isSafeInteger(grant?.delegationVersion)) {
          ownerDelegationVersion = Math.max(ownerDelegationVersion ?? 0, grant.delegationVersion);
        }
      }
    }
    const previousDelegationVersion = ownerDelegationVersion;
    const grantScope = (actors) => createHash('sha256').update(JSON.stringify(actors.sort())).digest('hex');
    const previousActors = Object.keys(existing?.adminDelegations ?? {});
    const previousGrantScope = existing?.ownerGrantScope ??
      (previousActors.length ? grantScope(previousActors) : undefined);
    if (from === ownerPeerId) {
      const requestedDelegationVersion = body.delegationVersion;
      const hasDelegationVersion = requestedDelegationVersion !== undefined;
      if (hasDelegationVersion && (!Number.isSafeInteger(requestedDelegationVersion) || requestedDelegationVersion < 0)) {
        return reject(400, 'invalid delegationVersion', 'invalid_grants');
      }
      if (hasDelegationVersion && !Array.isArray(body.adminDelegations)) {
        return reject(400, 'adminDelegations required with delegationVersion', 'invalid_grants');
      }
      const verified = verifyEd25519Signature({
        payloadBytes: hasDelegationVersion
          ? buildOwnerGroupMembersV2SignaturePayload({ id, from, groupId, ownerPeerId, memberPeerIds: normalizedMembers, timestampMs: ts, ttlSeconds: ttl, delegationVersion: requestedDelegationVersion })
          : buildGroupMembersSignaturePayload({ id, from, groupId, ownerPeerId, memberPeerIds: normalizedMembers, timestampMs: ts, ttlSeconds: ttl }),
        signatureB64: sig,
        signingPubB64: signingPub,
      });
      if (!verified) return reject(401, 'invalid signature', 'invalid_signature');
      const verifiedKey = parseBase64(signingPub).toString('base64');
      if (ownerSigningKey && ownerSigningKey !== verifiedKey) {
        return reject(401, 'owner signing key mismatch', 'owner_key_mismatch');
      }
      ownerSigningKey = verifiedKey;
      if (hasDelegationVersion) {
        if (requestedDelegationVersion < ownerDelegationVersion) {
          return reject(409, 'stale delegationVersion', 'delegation_version_stale');
        }
        ownerDelegationVersion = requestedDelegationVersion;
        validatedAdminDelegations = Object.create(null);
        const protectedSets = [];
        for (const delegation of body.adminDelegations) {
          if (!delegation || typeof delegation !== 'object') return reject(400, 'invalid admin delegation', 'invalid_grants');
          const { version, groupId: delegatedGroupId, adminPeerId, permissions, expiresAtMs, delegationVersion, protectedPeerIds, ownerSigningPub, ownerSig } = delegation;
          if (
            version !== 1 || delegatedGroupId !== groupId || typeof adminPeerId !== 'string' ||
            !Array.isArray(permissions) || permissions.some((right) => typeof right !== 'string') ||
            !Number.isSafeInteger(expiresAtMs) || delegationVersion !== requestedDelegationVersion ||
            !Array.isArray(protectedPeerIds) || protectedPeerIds.some((peer) => typeof peer !== 'string') ||
            ownerSigningPub !== signingPub || typeof ownerSig !== 'string' ||
            adminPeerId === ownerPeerId || Object.hasOwn(validatedAdminDelegations, adminPeerId)
          ) return reject(400, 'invalid reissued admin delegation', 'invalid_grants');
          if (expiresAtMs <= now) return reject(400, 'invalid reissued admin delegation', 'delegation_expired');
          const delegationVerified = verifyEd25519Signature({
            payloadBytes: buildGroupAdminDelegationPayload({ groupId, adminPeerId, permissions, expiresAtMs, delegationVersion, protectedPeerIds }),
            signatureB64: ownerSig,
            signingPubB64: ownerSigningPub,
          });
          if (!delegationVerified) return reject(401, 'invalid reissued admin delegation signature', 'invalid_signature');
          protectedSets.push(normalizePeerIdList(protectedPeerIds));
          const policy = adminGrantPolicy(delegation);
          grantPolicies.push(policy);
          validatedAdminDelegations[adminPeerId] = {
            ownerSig,
            delegationVersion,
            expiresAtMs,
            policyDigest: rosterHash(policy),
          };
        }
        const expectedProtected = new Set([ownerPeerId, ...Object.keys(validatedAdminDelegations)]);
        if (protectedSets.some((peers) => peers.length !== expectedProtected.size ||
            peers.some((peer) => !expectedProtected.has(peer)))) {
          return reject(400, 'incomplete admin delegations', 'incomplete_grants');
        }
      }
    } else {
      const delegation = body.adminDelegation;
      if (!delegation || typeof delegation !== 'object') return reject(403, 'owner delegation required', 'delegation_denied');
      const { version, groupId: delegatedGroupId, adminPeerId, permissions, expiresAtMs, delegationVersion, protectedPeerIds, ownerSigningPub, ownerSig } = delegation;
      const memberAction = body.memberAction;
      const changedPeerIds = normalizePeerIdList(body.changedPeerIds);
      if (
        version !== 1 || delegatedGroupId !== groupId || adminPeerId !== from ||
        !Array.isArray(permissions) || permissions.some((right) => typeof right !== 'string') ||
        !Number.isSafeInteger(expiresAtMs) || !Number.isSafeInteger(delegationVersion) ||
        !Array.isArray(protectedPeerIds) || protectedPeerIds.some((peer) => typeof peer !== 'string') ||
        typeof ownerSigningPub !== 'string' || typeof ownerSig !== 'string' ||
        (memberAction !== 'add' && memberAction !== 'remove') || changedPeerIds.length === 0
      ) return reject(400, 'invalid admin delegation', 'invalid_grants');
      if (expiresAtMs <= now) return reject(403, 'admin delegation expired', 'delegation_expired');
      const requiredPermission = memberAction === 'add' ? 'members:add' : 'members:remove';
      if (!permissions.includes(requiredPermission)) return reject(403, 'admin delegation forbids operation', 'delegation_denied');
      if (!existing || existing.provisional || existing.expiredAtMs) return reject(409, 'owner membership update required', 'owner_snapshot_required');
      const currentDelegation = Object.hasOwn(existing.adminDelegations ?? {}, from) && existing.adminDelegations[from];
      if (
        !existing.memberPeerIds.has(from) || !currentDelegation ||
        currentDelegation.delegationVersion !== delegationVersion ||
        ownerDelegationVersion !== delegationVersion
      ) return reject(403, 'admin delegation revoked', 'delegation_revoked');
      if (currentDelegation.expiresAtMs <= now) {
        return reject(403, 'admin delegation expired', 'delegation_expired');
      }
      const exactGrant = currentDelegation.ownerSig === ownerSig && currentDelegation.expiresAtMs === expiresAtMs;
      if (ownerSigningKey && ownerSigningKey !== parseBase64(ownerSigningPub)?.toString('base64')) {
        return exactGrant
          ? reject(401, 'owner signing key mismatch', 'owner_key_mismatch')
          : reject(403, 'admin delegation revoked', 'owner_key_mismatch');
      }
      // Older records can authenticate the exact token by its retained signature.
      // An equivalent reissue needs the pinned key and the per-admin policy.
      if (!exactGrant && (!ownerSigningKey || !currentDelegation.policyDigest ||
          expiresAtMs <= currentDelegation.expiresAtMs ||
          expiresAtMs - LEGACY_ADMIN_GRANT_LIFETIME_MS > now + MAX_FUTURE_SKEW_MS)) {
        return reject(403, 'admin delegation revoked', 'delegation_reissue_denied');
      }
      if (currentDelegation.policyDigest && currentDelegation.policyDigest !== rosterHash(adminGrantPolicy(delegation))) {
        return reject(403, 'admin delegation revoked', 'delegation_policy_mismatch');
      }
      const protectedIds = normalizePeerIdList(protectedPeerIds);
      if (!protectedIds.includes(ownerPeerId) || changedPeerIds.some((peerId) => protectedIds.includes(peerId))) {
        return reject(403, 'admin cannot change protected member', 'protected_member');
      }
      const ownerDelegationVerified = verifyEd25519Signature({
        payloadBytes: buildGroupAdminDelegationPayload({ groupId, adminPeerId: from, permissions, expiresAtMs, delegationVersion, protectedPeerIds }),
        signatureB64: ownerSig,
        signingPubB64: ownerSigningPub,
      });
      if (!ownerDelegationVerified) return reject(401, 'invalid admin delegation signature', 'invalid_signature');
      const expectedMembers = new Set(existing.memberPeerIds);
      for (const peerId of changedPeerIds) memberAction === 'add' ? expectedMembers.add(peerId) : expectedMembers.delete(peerId);
      if (!expectedMembers.has(ownerPeerId) || expectedMembers.size !== normalizedMembers.length ||
          !normalizedMembers.every((peerId) => expectedMembers.has(peerId))) {
        return reject(409, 'membership delta mismatch', 'delta_mismatch');
      }
      const adminVerified = verifyEd25519Signature({
        payloadBytes: buildDelegatedGroupMembersSignaturePayload({ id, from, groupId, ownerPeerId, memberPeerIds: normalizedMembers, timestampMs: ts, ttlSeconds: ttl, memberAction, changedPeerIds, delegationVersion, delegationExpiresAtMs: expiresAtMs, delegationSignature: ownerSig }),
        signatureB64: sig,
        signingPubB64: signingPub,
      });
      if (!adminVerified) return reject(401, 'invalid signature', 'invalid_signature');
    }
  
    const signatureId = rosterHash(parseBase64(sig));
    const grantSignatures = Object.values(validatedAdminDelegations ?? {}).map(({ ownerSig }) => ownerSig).sort();
    const grantDigest = createHash('sha256').update(JSON.stringify(grantSignatures)).digest('hex');
    const grantPolicyDigest = validatedAdminDelegations ? rosterHash(JSON.stringify(grantPolicies.sort())) : undefined;
    // A verified, versioned empty set is a commitment. Unversioned updates
    // carry no grant information and must retain the previous scope.
    const nextGrantScope = validatedAdminDelegations === null
      ? undefined
      : grantScope(Object.keys(validatedAdminDelegations));
    // The legacy ID is signed but carries no revision. Bind it to the verified
    // actor and semantic request, and only acknowledge a retry of the current head.
    const operationKey = rosterHash(JSON.stringify([from, id]));
    const delegation = body.adminDelegation;
    const digestOperation = (grants) => rosterHash(JSON.stringify([
      parseBase64(signingPub).toString('base64'), ownerPeerId, normalizedMembers, ttl,
      from === ownerPeerId
        ? [body.delegationVersion, grants]
        : [body.memberAction, normalizePeerIdList(body.changedPeerIds), delegation.ownerSig],
    ]));
    const operationDigest = digestOperation(grantDigest);
    const acknowledgeDuplicate = (reason, reissue = false) => {
      if (existing.expiredAtMs) return reject(409, 'fresh owner membership update required', 'owner_snapshot_required');
      for (const [admin, grant] of Object.entries(validatedAdminDelegations ?? {})) {
        const previous = Object.hasOwn(existing.adminDelegations ?? {}, admin) && existing.adminDelegations[admin];
        if (!existing.memberPeerIds.has(admin) || !previous || previous.delegationVersion !== grant.delegationVersion) {
          return reject(409, 'admin delegation revoked', 'delegation_revoked');
        }
        if (previous.expiresAtMs <= now) return reject(409, 'admin delegation expired', 'delegation_expired');
        if (previous.policyDigest && previous.policyDigest !== grant.policyDigest) {
          return reject(409, 'roster operation changed', 'delegation_policy_mismatch');
        }
        const exactGrant = previous.ownerSig === grant.ownerSig && previous.expiresAtMs === grant.expiresAtMs;
        if (!exactGrant && (!reissue || !existing.ownerSigningKey || !previous.policyDigest ||
            grant.expiresAtMs <= previous.expiresAtMs ||
            grant.expiresAtMs !== ts + LEGACY_ADMIN_GRANT_LIFETIME_MS)) {
          return reject(409, 'roster operation changed', 'delegation_reissue_denied');
        }
      }
      event('decision', 'skipped', reason);
      return res.json({ ok: true, groupId, ownerPeerId, members: normalizedMembers.length });
    };
    if (existing?.lastRosterWrite?.signatureId === signatureId) {
      if (existing.lastRosterWrite.grantDigest !== grantDigest) {
        return reject(409, 'different grants for the same owner signature', 'grant_snapshot_mismatch');
      }
      return acknowledgeDuplicate('duplicate_signature');
    } else {
      const recentRosterWrites = (existing?.recentRosterWrites ?? []).filter(({ expiresAtMs }) => expiresAtMs > now);
      if (!existing?.recentRosterWrites && existing?.lastRosterWrite?.signatureId) {
        // Older snapshots stored only the latest signature, without its time.
        recentRosterWrites.push({
          signatureId: existing.lastRosterWrite.signatureId,
          expiresAtMs: now + MAX_MESSAGE_TTL_SECONDS * 1000 + MAX_FUTURE_SKEW_MS,
        });
      }
      if (recentRosterWrites.some((write) => write.signatureId === signatureId)) {
        return reject(409, 'roster signature already superseded', 'superseded_signature');
      }
      const currentWrite = existing?.lastRosterWrite;
      if (currentWrite?.operationKey === operationKey) {
        if (currentWrite.operationDigest === operationDigest) return acknowledgeDuplicate('duplicate_operation');
        if (grantPolicyDigest === undefined || currentWrite.operationDigest !== digestOperation(currentWrite.grantDigest)) {
          return reject(409, 'roster operation changed', 'operation_payload_mismatch');
        }
        if (currentWrite.grantPolicyDigest !== grantPolicyDigest) {
          return reject(409, 'roster operation changed', 'delegation_policy_mismatch');
        }
        // The admin path checks the same immutable policy and original expiry.
        // No retry refreshes membership retention, stores an alias or uses a slot.
        return acknowledgeDuplicate('duplicate_operation_reissued_grants', true);
      }
      if (recentRosterWrites.some((write) => write.operationKey === operationKey)) {
        return reject(409, 'roster operation already superseded', 'superseded_operation');
      }
      if (nextGrantScope !== undefined && previousGrantScope !== undefined &&
          ownerDelegationVersion === previousDelegationVersion &&
          nextGrantScope !== previousGrantScope) {
        return reject(409, 'changed admin grant set at the same delegationVersion', 'grant_snapshot_mismatch');
      }
      if (recentRosterWrites.length >= MAX_LIVE_ROSTER_SIGNATURES) {
        return reject(429, 'roster replay window full', 'replay_window_full');
      }
      try {
        groupMemberships.set(groupId, {
          ownerPeerId,
          ownerSigningKey,
          ownerDelegationVersion,
          ownerGrantScope: nextGrantScope ?? previousGrantScope,
          memberPeerIds: new Set(normalizedMembers),
          adminDelegations: validatedAdminDelegations ?? existing?.adminDelegations ?? {},
          lastRosterWrite: { signatureId, grantDigest, grantPolicyDigest, operationKey, operationDigest },
          recentRosterWrites: [...recentRosterWrites, { signatureId, operationKey, operationDigest, expiresAtMs: ts + ttl * 1000 }],
          updatedAtMs: now,
          provisional: false,
        });
      } catch (error) {
        if (!(error instanceof RosterStorageError)) throw error;
        return reject(503, 'membership persistence unavailable', error.reason);
      }
      event('decision', 'ok', 'snapshot_saved');
    }
  
    return res.json({
      ok: true,
      groupId,
      ownerPeerId,
      members: normalizedMembers.length,
    });
  });
  
  app.post('/relay/blob/upload', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
  
    const required = ['id', 'from', 'groupId', 'fileName', 'ts', 'ttl', 'payload', 'sig', 'signingPub'];
    for (const key of required) {
      if (!(key in body)) {
        return res.status(400).json({ error: `missing ${key}` });
      }
    }
  
    const { id, from, groupId, fileName, mimeType, ts, ttl, payload, sig, signingPub } = body;
    if (
      typeof id !== 'string' ||
      typeof from !== 'string' ||
      typeof groupId !== 'string' ||
      typeof fileName !== 'string'
    ) {
      return res.status(400).json({ error: 'invalid id/from/groupId/fileName' });
    }
    if (!Number.isFinite(ts) || !Number.isFinite(ttl)) {
      return res.status(400).json({ error: 'invalid ts/ttl' });
    }
  
    const payloadBytes = parseBase64(payload);
    if (!payloadBytes) {
      return res.status(400).json({ error: 'invalid payload encoding' });
    }
  
    const signaturePayload = buildBlobSignaturePayload({
      id,
      from,
      groupId,
      fileName,
      mimeType: typeof mimeType === 'string' ? mimeType : '',
      timestampMs: ts,
      ttlSeconds: ttl,
      payloadBytes,
    });
  
    const verified = verifyEd25519Signature({
      payloadBytes: signaturePayload,
      signatureB64: sig,
      signingPubB64: signingPub,
    });
    if (!verified) {
      return res.status(401).json({ error: 'invalid signature' });
    }
  
    const existing = blobs.get(id);
    if (existing) {
      return res.json({ ok: true, blobId: id, duplicate: true });
    }
  
    const blob = {
      id,
      from,
      groupId,
      fileName,
      mimeType: typeof mimeType === 'string' ? mimeType : null,
      sizeBytes: payloadBytes.length,
      payload,
      ts,
      ttl,
      sig,
      signingPub,
    };
  
    blobs.set(id, { blob, insertedAtMs: nowMs() });
    return res.json({ ok: true, blobId: id, duplicate: false });
  });
  
  app.post('/relay/blob/upload/chunk', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
  
    const required = ['id', 'from', 'groupId', 'fileName', 'ts', 'ttl', 'chunkIndex', 'totalChunks', 'payload'];
    for (const key of required) {
      if (!(key in body)) {
        return res.status(400).json({ error: `missing ${key}` });
      }
    }
  
    const { id, from, groupId, fileName, mimeType, ts, ttl, chunkIndex, totalChunks, payload } = body;
    if (
      typeof id !== 'string' ||
      typeof from !== 'string' ||
      typeof groupId !== 'string' ||
      typeof fileName !== 'string'
    ) {
      return res.status(400).json({ error: 'invalid id/from/groupId/fileName' });
    }
    if (!Number.isFinite(ts) || !Number.isFinite(ttl)) {
      return res.status(400).json({ error: 'invalid ts/ttl' });
    }
    if (!Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks)) {
      return res.status(400).json({ error: 'invalid chunkIndex/totalChunks' });
    }
    if (chunkIndex < 0 || totalChunks <= 0 || chunkIndex >= totalChunks || totalChunks > 10000) {
      return res.status(400).json({ error: 'chunk range invalid' });
    }
  
    const chunkBytes = parseBase64(payload);
    if (!chunkBytes) {
      return res.status(400).json({ error: 'invalid payload encoding' });
    }
  
    const key = uploadKey(id, from, groupId);
    const existingUpload = blobUploads.get(key);
    if (existingUpload) {
      if (existingUpload.meta.totalChunks !== totalChunks) {
        return res.status(409).json({ error: 'totalChunks mismatch' });
      }
    }
  
    const upload = existingUpload || {
      meta: {
        id,
        from,
        groupId,
        fileName,
        mimeType: typeof mimeType === 'string' ? mimeType : null,
        ts,
        ttl,
        totalChunks,
      },
      chunks: new Map(),
      insertedAtMs: nowMs(),
    };
  
    upload.chunks.set(chunkIndex, chunkBytes);
    blobUploads.storeChunk(key, chunkIndex, chunkBytes);
    blobUploads.set(key, upload);
  
    return res.json({ ok: true, id, chunkIndex, totalChunks, received: upload.chunks.size });
  });
  
  app.post('/relay/blob/upload/complete', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
  
    const required = ['id', 'from', 'groupId', 'fileName', 'ts', 'ttl', 'totalChunks', 'sig', 'signingPub'];
    for (const key of required) {
      if (!(key in body)) {
        return res.status(400).json({ error: `missing ${key}` });
      }
    }
  
    const { id, from, groupId, fileName, mimeType, ts, ttl, totalChunks, sig, signingPub } = body;
    if (
      typeof id !== 'string' ||
      typeof from !== 'string' ||
      typeof groupId !== 'string' ||
      typeof fileName !== 'string'
    ) {
      return res.status(400).json({ error: 'invalid id/from/groupId/fileName' });
    }
    if (!Number.isFinite(ts) || !Number.isFinite(ttl)) {
      return res.status(400).json({ error: 'invalid ts/ttl' });
    }
    if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > 10000) {
      return res.status(400).json({ error: 'invalid totalChunks' });
    }
  
    const key = uploadKey(id, from, groupId);
    const upload = blobUploads.get(key);
    if (!upload) {
      return res.status(404).json({ error: 'upload session not found' });
    }
  
    if (upload.chunks.size !== totalChunks) {
      return res.status(409).json({
        error: 'missing chunks',
        expected: totalChunks,
        received: upload.chunks.size,
      });
    }
  
    const parts = [];
    for (let i = 0; i < totalChunks; i++) {
      const part = upload.chunks.get(i);
      if (!part) {
        return res.status(409).json({ error: `missing chunk ${i}` });
      }
      parts.push(part);
    }
    const payloadBytes = Buffer.concat(parts);
  
    const signaturePayload = buildBlobSignaturePayload({
      id,
      from,
      groupId,
      fileName,
      mimeType: typeof mimeType === 'string' ? mimeType : '',
      timestampMs: ts,
      ttlSeconds: ttl,
      payloadBytes,
    });
  
    const verified = verifyEd25519Signature({
      payloadBytes: signaturePayload,
      signatureB64: sig,
      signingPubB64: signingPub,
    });
    if (!verified) {
      return res.status(401).json({ error: 'invalid signature' });
    }
  
    const existing = blobs.get(id);
    if (!existing) {
      const blob = {
        id,
        from,
        groupId,
        fileName,
        mimeType: typeof mimeType === 'string' ? mimeType : null,
        sizeBytes: payloadBytes.length,
        payload: payloadBytes.toString('base64'),
        ts,
        ttl,
        sig,
        signingPub,
      };
      blobs.set(id, { blob, insertedAtMs: nowMs() });
    }
  
    blobUploads.delete(key);
    return res.json({ ok: true, blobId: id, duplicate: !!existing });
  });
  
  app.get('/relay/blob/:blobId', (req, res) => {
    const blobId = req.params.blobId;
    if (!blobId || typeof blobId !== 'string') {
      return res.status(400).json({ error: 'missing blobId' });
    }
  
    pruneBlobs();
    const item = blobs.get(blobId);
    if (!item) {
      return res.status(404).json({ error: 'blob not found' });
    }
  
    const { blob } = item;
    return res.json({
      id: blob.id,
      groupId: blob.groupId,
      fileName: blob.fileName,
      mimeType: blob.mimeType,
      sizeBytes: blob.sizeBytes,
      payload: blob.payload,
    });
  });
  
  app.get('/relay/fetch', (req, res) => {
    const recipient = req.query.to;
    if (typeof recipient !== 'string') {
      return res.status(400).json({ error: 'missing to' });
    }
  
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const limitRaw = req.query.limit;
    const limit = Math.min(
      Number.parseInt(typeof limitRaw === 'string' ? limitRaw : '50', 10) || 50,
      500,
    );
  
    pruneRecipient(recipient, res.locals.retentionOperation);
  
    const list = store.get(recipient) || [];
    let startIdx = 0;
    if (cursor) {
      const idx = list.findIndex((item) => item.envelope.id === cursor);
      if (idx >= 0) startIdx = idx + 1;
    }
  
    const slice = list.slice(startIdx, startIdx + limit).map((item) => item.envelope);
    const nextCursor = slice.length ? slice[slice.length - 1].id : cursor;
  
    res.json({ messages: slice, cursor: nextCursor });
  });
  
  app.post('/relay/ack', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
  
    const required = ['id', 'from', 'to', 'ts', 'sig', 'signingPub'];
    for (const key of required) {
      if (!(key in body)) {
        return res.status(400).json({ error: `missing ${key}` });
      }
    }
  
    const { id, from, to, ts, sig, signingPub } = body;
    if (typeof id !== 'string' || typeof from !== 'string' || typeof to !== 'string') {
      return res.status(400).json({ error: 'invalid id/from/to' });
    }
    if (!Number.isSafeInteger(ts)) {
      return res.status(400).json({ error: 'invalid ts' });
    }
  
    const signaturePayload = buildAckSignaturePayload({
      id,
      from,
      to,
      timestampMs: ts,
    });
    const verified = verifyEd25519Signature({
      payloadBytes: signaturePayload,
      signatureB64: sig,
      signingPubB64: signingPub,
    });
    if (!verified) {
      return res.status(401).json({ error: 'invalid signature' });
    }
  
    if (!acknowledge(to, id, ts, res.locals.retentionOperation)) {
      return res.status(503).json({ error: 'ack capacity reached' });
    }
  
    res.json({ ok: true });
  });
  app.use(retentionRoutes, (error, _req, res, next) => {
    if (!res.locals.retentionOperation || error instanceof RosterStorageError) return next(error);
    protocolEvent('relay', 'persistence', 'failed', 'retention_operation_failed', res.locals.retentionOperation);
    return res.status(500).json({ error: 'relay storage unavailable' });
  });
  
}
