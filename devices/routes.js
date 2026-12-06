// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { normalizeApplicationVersion } from './application-version.js';
import { protocolEvent } from '../observability/protocol-events.js';

export function registerDeviceRoutes({
  app,
  requireAuth,
  requireSignedRequest,
  buildRegisterSignaturePayload,
  buildUnregisterSignaturePayload,
  buildAccessPolicySignaturePayload,
  buildSelfCheckSignaturePayload,
  verifyAndBindPeerIdentity,
  enforcePeerIdentityBinding,
  observability,
  deviceRegistry,
  normalizeUserId,
  normalizeDeviceId,
  normalizeStringValue,
  normalizeTokenInput,
  normalizeVoipTokenInput,
  normalizePlatform,
  normalizeAccessPolicySnapshot,
  sendSelfCheck,
}) {
  app.post('/devices/register', requireAuth, requireSignedRequest(buildRegisterSignaturePayload), async (req, res) => {
    const userId = normalizeUserId(req.body?.userId);
    const deviceId = normalizeDeviceId(req.body?.deviceId);
    const messageToken = normalizeStringValue(req.body?.messageToken, 4096)
      || normalizeTokenInput(req.body?.token);
    const requestedMessageProvider = normalizeStringValue(req.body?.messageProvider, 16)?.toLowerCase() || 'fcm';
    const voipToken = normalizeVoipTokenInput(req.body?.voipToken);
    const platform = normalizePlatform(req.body?.platform);
    const appVersion = normalizeApplicationVersion(req.body?.appVersion);
    if (!userId || !deviceId || !messageToken || !platform) {
      return res.status(400).json({ error: 'invalid_payload' });
    }
    const binding = await verifyAndBindPeerIdentity({
      peerId: userId,
      signingPubB64: req.body.signingPub,
      body: req.body,
      source: 'devices_register',
    });
    if (!binding.ok) {
      return res.status(binding.error === 'identity_binding_conflict' ? 409 : 401).json({
        error: binding.error,
      });
    }
    if (await observability.isPeerBanned(userId)) {
      return res.status(403).json({ error: 'peer_banned' });
    }
    const operationId = randomUUID();
    const event = (result, reasonCode) => protocolEvent(
      'push', 'persist', result, reasonCode, operationId, 'PUSH_DEVICE_REGISTRATION',
    );
    event('start', 'none');
    let device;
    try {
      device = await deviceRegistry.registerDevice({
        userId,
        deviceId,
        token: messageToken,
        voipToken,
        platform,
        appVersion,
        messageProvider: requestedMessageProvider,
      });
    } catch {
      event('failed', 'registration_storage_write_failed');
      return res.status(503).json({ error: 'registration_unavailable' });
    }
    event('success', appVersion ? 'none' : 'version_unreported');
    observability.recordDeviceRegister({ platform, messageProvider: device.messageProvider });
    return res.json({
      ok: true,
      device: deviceRegistry.devicePublicView(device),
      identityBinding: binding.legacy ? 'legacy' : 'verified',
    });
  });

  app.post('/devices/self-check', requireAuth, requireSignedRequest(buildSelfCheckSignaturePayload), async (req, res) => {
    const userId = normalizeUserId(req.body?.userId);
    const deviceId = normalizeDeviceId(req.body?.deviceId);
    const token = normalizeStringValue(req.body?.token, 4096);
    const provider = normalizeStringValue(req.body?.messageProvider, 16)?.toLowerCase();
    const checkId = normalizeStringValue(req.body?.checkId, 256);
    const ephemeralPublicKey = normalizeStringValue(req.body?.ephemeralPublicKey, 256);
    const ciphertext = normalizeStringValue(req.body?.ciphertext, 8192);
    const expiresAt = Number.parseInt(String(req.body?.expiresAt), 10);
    if (!userId || !deviceId || !token || !['fcm', 'apns'].includes(provider)
      || !checkId || !ephemeralPublicKey || !ciphertext || !Number.isFinite(expiresAt)
      || expiresAt <= Date.now() || expiresAt > Date.now() + 5 * 60 * 1000) {
      return res.status(400).json({ error: 'invalid_payload' });
    }
    const binding = await enforcePeerIdentityBinding({
      peerId: userId,
      signingPubB64: req.body.signingPub,
      source: 'devices_self_check',
    });
    if (!binding.ok) return res.status(401).json({ error: binding.error });
    if (await observability.isPeerBanned(userId)) return res.status(403).json({ error: 'peer_banned' });
    try {
      await sendSelfCheck({ provider, token, checkId, ephemeralPublicKey, ciphertext, expiresAt });
      return res.json({ ok: true, checkId, expiresAt });
    } catch (_) {
      return res.status(502).json({ error: 'self_check_delivery_failed' });
    }
  });

  app.post('/devices/access-policy', requireAuth, requireSignedRequest(buildAccessPolicySignaturePayload), async (req, res) => {
    const snapshot = normalizeAccessPolicySnapshot(req.body);
    if (!snapshot) {
      return res.status(400).json({ error: 'invalid_payload' });
    }
    const binding = await enforcePeerIdentityBinding({
      peerId: snapshot.userId,
      signingPubB64: req.body.signingPub,
      source: 'devices_access_policy',
    });
    if (!binding.ok) {
      return res.status(401).json({ error: binding.error });
    }
    if (await observability.isPeerBanned(snapshot.userId)) {
      return res.status(403).json({ error: 'peer_banned' });
    }
    const result = await observability.upsertAccessPolicy(snapshot);
    console.log('[push][access-policy]', {
      userId: snapshot.userId,
      allowMessagesOnlyFromContacts: snapshot.allowMessagesOnlyFromContacts,
      contactsCount: snapshot.contactPeerIds.length,
      blockedCount: snapshot.blockedPeerIds.length,
      policyVersion: snapshot.policyVersion,
      snapshotHash: snapshot.snapshotHash,
      result: result.stale ? 'stale' : (result.ok ? 'ok' : 'failed'),
      effectivePolicyVersion: result.policyVersion,
    });
    return res.json(result);
  });

  app.post('/devices/unregister', requireAuth, requireSignedRequest(buildUnregisterSignaturePayload), async (req, res) => {
    const userId = normalizeUserId(req.body?.userId);
    const deviceId = normalizeDeviceId(req.body?.deviceId);
    const token = normalizeTokenInput(req.body?.token);
    if (!userId || !deviceId || !token) {
      return res.status(400).json({ error: 'invalid_payload' });
    }
    const existing = deviceRegistry.getDevice({ userId, deviceId });
    const ok = await deviceRegistry.unregisterDevice({ userId, deviceId, token });
    if (ok) {
      observability.recordDeviceUnregister({
        platform: existing?.platform || 'unknown',
        messageProvider: existing?.messageProvider || 'unknown',
      });
    }
    return res.json({ ok });
  });

  app.get('/devices/by-user/:userId', requireAuth, (req, res) => {
    const userId = normalizeUserId(req.params.userId);
    if (!userId) {
      return res.status(400).json({ error: 'invalid_user_id' });
    }
    const devices = deviceRegistry.listDevicesForUser(userId);
    return res.json({ ok: true, userId, devices });
  });
}
