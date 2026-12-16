// SPDX-License-Identifier: AGPL-3.0-only

import express from 'express';
import crypto from 'crypto';
import { sourceInfo } from './source-info.js';
import { protocolEvent } from './observability/protocol-events.js';
import {
  allowsVoipDelivery,
  backgroundApnsConfig,
  isGroupKeyWake,
  isSilentWakeUp,
  isVisibleChatMessagePush,
  keyHintValidationError,
  requiresAccessPolicy,
  iosMessagePushMode,
} from './delivery/notification-policy.js';
import { PushObservability } from './observability.js';
import {
  createDeviceRegistry,
  shouldInvalidateMessageToken,
  shouldInvalidateVoipToken,
} from './devices/registry.js';
import { registerDeviceRoutes } from './devices/routes.js';
import {
  buildPushEventDedupBody,
  createDedupCache,
} from './delivery/dedup-cache.js';
import { acquireControlWake, controlWakeScope, releaseControlWake } from './delivery/control-wake-claim.js';
import { createPushProviders } from './delivery/providers.js';
import { registerModerationRoutes } from './moderation/routes.js';
import { moderationPolicyMessage, normalizeModerationAction, normalizeModerationStatus } from './moderation/workflow.js';
import { createIdentityBindingService } from './security/identity-bindings.js';
import { createRoutingAuthority } from './routing/authority-descriptor.js';
import {
  createSignedRequestVerifier,
  verifyEd25519Signature,
} from './security/signed-requests.js';

const app = express();
app.use(express.json({ limit: process.env.PUSH_BODY_LIMIT || '2mb' }));
const sourceMetadata = sourceInfo();

app.use((req, res, next) => {
  const startedAt = Date.now();
  const requestId = crypto.randomUUID().slice(0, 8);
  console.log(
    `[push][http][in] id=${requestId} method=${req.method} path=${req.originalUrl} ip=${req.ip || '-'} ua=${req.get('user-agent') || '-'}`,
  );
  res.on('finish', () => {
    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[push][http][out] id=${requestId} status=${res.statusCode} elapsedMs=${elapsedMs}`,
    );
  });
  next();
});

const PORT = Number.parseInt(process.env.PORT || '4500', 10);
const API_TOKEN = (process.env.PUSH_API_TOKEN || '').trim();
const MODERATION_ADMIN_TOKEN = (process.env.MODERATION_ADMIN_TOKEN || API_TOKEN).trim();
const DEDUP_TTL_SECONDS = Number.parseInt(process.env.PUSH_DEDUP_TTL_SECONDS || '30', 10);
const MAX_DEVICES_PER_USER = Number.parseInt(process.env.PUSH_MAX_DEVICES_PER_USER || '20', 10);
const SIGNATURE_SKEW_SECONDS = Number.parseInt(process.env.PUSH_SIGNATURE_SKEW_SECONDS || '120', 10);
const SIGNED_ID_TTL_SECONDS = Number.parseInt(process.env.PUSH_SIGNED_ID_TTL_SECONDS || '300', 10);
const MODERATION_STATUS_SIGNING_PRIVATE_KEY = (process.env.MODERATION_STATUS_SIGNING_PRIVATE_KEY || '').trim();
const PUSH_ROUTING_DESCRIPTOR_JSON = (process.env.PUSH_ROUTING_DESCRIPTOR_JSON || '').trim();
const PUSH_ROUTING_PRIVATE_KEY = (process.env.PUSH_ROUTING_PRIVATE_KEY || '').trim();
const PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE =
  (process.env.PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE || 'allow').trim().toLowerCase() === 'drop'
    ? 'drop'
    : 'allow';

const FCM_PROJECT_ID = (process.env.FCM_PROJECT_ID || '').trim();
const FCM_CREDENTIALS_JSON = (process.env.FCM_CREDENTIALS_JSON || '').trim();
const APNS_TEAM_ID = (process.env.APNS_TEAM_ID || '').trim();
const APNS_KEY_ID = (process.env.APNS_KEY_ID || '').trim();
const APNS_PRIVATE_KEY = (process.env.APNS_PRIVATE_KEY || '').trim();
const APNS_VOIP_TOPIC = (process.env.APNS_VOIP_TOPIC || '').trim();
const APNS_MESSAGES_TOPIC = (process.env.APNS_MESSAGES_TOPIC || '').trim();
const APNS_USE_SANDBOX = (process.env.APNS_USE_SANDBOX || 'true').trim().toLowerCase() !== 'false';

const dedup = createDedupCache({
  ttlSeconds: DEDUP_TTL_SECONDS,
  normalizeTokenInput,
});
const pushProviders = createPushProviders({
  fcmProjectId: FCM_PROJECT_ID,
  fcmCredentialsJson: FCM_CREDENTIALS_JSON,
  apnsTeamId: APNS_TEAM_ID,
  apnsKeyId: APNS_KEY_ID,
  apnsPrivateKey: APNS_PRIVATE_KEY,
  apnsVoipTopic: APNS_VOIP_TOPIC,
  apnsMessagesTopic: APNS_MESSAGES_TOPIC,
  apnsUseSandbox: APNS_USE_SANDBOX,
  normalizeStringValue,
});
const observability = new PushObservability();
await observability.init();
const deviceRegistry = createDeviceRegistry({
  maxDevicesPerUser: MAX_DEVICES_PER_USER,
  observability,
});
await deviceRegistry.loadFromStorage();
console.log('[push][devices][restore]', {
  dbReady: observability.dbReady,
  ...deviceRegistry.stats(),
});
const signedRequests = createSignedRequestVerifier({
  skewSeconds: SIGNATURE_SKEW_SECONDS,
  signedIdTtlSeconds: SIGNED_ID_TTL_SECONDS,
  normalizeStringValue,
});
const { requireSignedRequest } = signedRequests;
const identityBindings = createIdentityBindingService({
  observability,
  normalizeStringValue,
  verifyEd25519Signature,
});
const {
  readIdentityBindingFields,
  verifyAndBindPeerIdentity,
  enforcePeerIdentityBinding,
} = identityBindings;
const signModerationStatus = createModerationStatusSigner(MODERATION_STATUS_SIGNING_PRIVATE_KEY);
const routingAuthority = createRoutingAuthority({
  descriptorJson: PUSH_ROUTING_DESCRIPTOR_JSON,
  privateKeyValue: PUSH_ROUTING_PRIVATE_KEY,
});
if (routingAuthority.error) {
  console.warn('[push][routing] authority unavailable:', routingAuthority.error);
}
const notifyModerationPolicy = createModerationPolicyNotifier({
  deviceRegistry,
  pushProviders,
  signModerationStatus,
});

async function measurePushDelivery({ payload, deliveryName, provider }, send) {
  const startedAt = Date.now();
  try {
    return await send();
  } finally {
    observability.recordPushDeliveryDuration({
      payload,
      deliveryName,
      provider,
      durationSeconds: (Date.now() - startedAt) / 1000,
    });
  }
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function rawPublicKeyB64(publicKey) {
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return der.subarray(spkiPrefix.length).toString('base64');
}

function createModerationStatusSigner(privateKeyValue) {
  if (!privateKeyValue) return null;
  let privateKey;
  try {
    privateKey = privateKeyValue.includes('BEGIN PRIVATE KEY')
      ? crypto.createPrivateKey(privateKeyValue)
      : crypto.createPrivateKey({
          key: Buffer.from(privateKeyValue, 'base64'),
          format: 'der',
          type: 'pkcs8',
        });
  } catch (error) {
    console.warn('[push][moderation] invalid status signing key:', error instanceof Error ? error.message : String(error));
    return null;
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const signingPub = rawPublicKeyB64(publicKey);
  const statusTimestamp = (value) => {
    if (!value) return '';
    if (value instanceof Date) return value.toISOString();
    return String(value);
  };
  return (score) => {
    const issuedAt = new Date().toISOString();
    const warningIssuedAt = statusTimestamp(score.warningIssuedAt);
    const bannedAt = statusTimestamp(score.bannedAt);
    const payload = [
      'peerlink_moderation_status_v1',
      score.peerId || '',
      score.policyState || 'clear',
      String(score.reportCount || 0),
      warningIssuedAt,
      bannedAt,
      issuedAt,
    ].join('|');
    return {
      schema: 'peerlink_moderation_status_v1',
      peerId: score.peerId,
      policyState: score.policyState || 'clear',
      reportCount: score.reportCount || 0,
      warningIssuedAt: warningIssuedAt || null,
      bannedAt: bannedAt || null,
      issuedAt,
      signingPub,
      sig: crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64'),
    };
  };
}

function createModerationPolicyNotifier({
  deviceRegistry,
  pushProviders,
  signModerationStatus,
}) {
  return async function notifyModerationPolicy({ score, action, note }) {
    const peerId = score?.peerId;
    if (!peerId) {
      return { sent: 0, failed: 0, devices: 0 };
    }
    const policyState = score.policyState || (action === 'ban' ? 'banned' : 'warning');
    const signedStatus = signModerationStatus ? signModerationStatus(score) : null;
    const reportCount = Number(score.reportCount || 0);
    const reporterCount = Number(score.reporterCount || 0);
    const messageKey = policyState === 'banned'
      ? 'moderationBanMessage'
      : policyState === 'warning'
        ? 'moderationWarningMessage'
        : 'moderationUnbanMessage';
    const payload = {
      type: 'moderation_policy',
      peerId,
      policyState,
      action,
      messageKey,
      reportCount: String(reportCount),
      reporterCount: String(reporterCount),
      message: moderationPolicyMessage(policyState),
      ...(note ? { moderatorNote: note } : {}),
      ...(signedStatus ? { signedStatus } : {}),
    };
    const standardTargets = deviceRegistry.getActiveTokensForUsers([peerId]);
    let sent = 0;
    let failed = 0;
    for (const target of standardTargets) {
      try {
        const provider = (target.messageProvider || 'fcm').toLowerCase();
        if (provider === 'apns') {
          const topic = pushProviders.normalizeApnsAlertTopic(APNS_MESSAGES_TOPIC);
          if (!topic) throw new Error('apns messages topic is not configured');
          await pushProviders.sendApnsBackground({
            token: target.token,
            topic,
            payload: {
              aps: {
                'content-available': 1,
              },
              ...payload,
            },
          });
        } else {
          await pushProviders.sendFcm({
            token: target.token,
            data: payload,
          });
        }
        sent += 1;
      } catch (error) {
        failed += 1;
        console.warn(
          `[push][moderation] policy push failed peerId=${peerId} deviceId=${target.deviceId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return {
      sent,
      failed,
      devices: standardTargets.length,
    };
  };
}

function parseBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const [scheme, token] = authHeader.split(' ');
  if (!scheme || !token || scheme.toLowerCase() !== 'bearer') {
    return null;
  }
  return token.trim();
}

function requireAuth(req, res, next) {
  if (!API_TOKEN) {
    return next();
  }
  const token = parseBearerToken(req.headers.authorization);
  if (token && token === API_TOKEN) {
    return next();
  }
  console.warn('[push][auth] unauthorized', {
    path: req.originalUrl,
    hasAuthorizationHeader: Boolean(req.headers.authorization),
    tokenLength: token ? token.length : 0,
  });
  return res.status(401).json({ error: 'unauthorized' });
}

function requireAdminAuth(req, res, next) {
  if (!MODERATION_ADMIN_TOKEN) {
    return res.status(503).json({ error: 'moderation_admin_token_required' });
  }
  const token = parseBearerToken(req.headers.authorization);
  if (token && token === MODERATION_ADMIN_TOKEN) {
    return next();
  }
  console.warn('[push][moderation][auth] unauthorized', {
    path: req.originalUrl,
    hasAuthorizationHeader: Boolean(req.headers.authorization),
    tokenLength: token ? token.length : 0,
  });
  return res.status(401).json({ error: 'unauthorized' });
}

function normalizeTokenInput(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('fcm:')) {
    return trimmed.slice('fcm:'.length);
  }
  return trimmed;
}

function normalizeVoipTokenInput(token) {
  const normalized = normalizeStringValue(token, 1024);
  if (!normalized) {
    return null;
  }
  return normalized.toLowerCase();
}

function normalizeStringValue(value, maxLen = 512) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLen) return null;
  return normalized;
}

function normalizeUserId(value) {
  return normalizeStringValue(value, 128);
}

function normalizePeerId(value) {
  return normalizeStringValue(value, 128);
}

function normalizeModerationReason(value) {
  const reason = normalizeStringValue(value, 64)?.toLowerCase();
  if (!reason) return null;
  const allowed = new Set(['spam', 'harassment', 'threats', 'illegal_content', 'illegalcontent', 'abusive_behavior', 'abusivebehavior', 'other']);
  if (!allowed.has(reason)) return null;
  if (reason === 'illegalcontent') return 'illegal_content';
  if (reason === 'abusivebehavior') return 'abusive_behavior';
  return reason;
}

function normalizeModerationReport(body) {
  if (!body || typeof body !== 'object') return null;
  const reporterPeerId = normalizePeerId(body.reporterPeerId || body.reporter_peer_id || body.from);
  const reportedPeerId = normalizePeerId(body.reportedPeerId || body.reported_peer_id || body.peerId);
  const reason = normalizeModerationReason(body.reason);
  if (!reporterPeerId || !reportedPeerId || !reason || reporterPeerId === reportedPeerId) return null;
  const clientId = normalizeStringValue(body.id || body.reportId, 256);
  const encryptedContent = body.encryptedContent && typeof body.encryptedContent === 'object'
    ? body.encryptedContent
    : (body.content && typeof body.content === 'object' ? body.content : null);
  const contentEncrypted = Boolean(body.contentEncrypted || encryptedContent);
  return {
    id: clientId || `report_${crypto.randomUUID()}`,
    type: normalizeStringValue(body.type, 64) || 'direct_report',
    reason,
    reporterPeerId,
    reportedPeerId,
    contentEncrypted,
    encryptedContent: encryptedContent ? normalizeJsonValue(encryptedContent) : null,
    clientCreatedAt: normalizeTimestamp(body.createdAt || body.clientCreatedAt),
  };
}

function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeDeviceId(value) {
  return normalizeStringValue(value, 256);
}

function normalizePlatform(value) {
  const platform = normalizeStringValue(value, 32);
  if (!platform) return null;
  return platform.toLowerCase();
}

function buildRegisterSignaturePayload(body, normalized) {
  const userId = normalizeUserId(body.userId);
  const deviceId = normalizeDeviceId(body.deviceId);
  const messageToken = normalizeStringValue(body.messageToken, 4096)
    || normalizeTokenInput(body.token);
  const messageProvider = normalizeStringValue(body.messageProvider, 16)?.toLowerCase() || 'fcm';
  const voipToken = normalizeVoipTokenInput(body.voipToken) || '';
  const platform = normalizePlatform(body.platform);
  const appVersion = normalizeStringValue(body.appVersion, 64) || '';
  const identityFields = readIdentityBindingFields(body);
  if (!userId || !deviceId || !messageToken || !platform) {
    throw new Error('invalid register fields');
  }
  if (identityFields && !identityFields.ok) {
    throw new Error(identityFields.error);
  }
  if (normalized.from !== userId) {
    throw new Error('from must match userId');
  }
  const identitySuffix = identityFields
    ? `|${identityFields.schemaVersion}|${identityFields.identityNonce}|${identityFields.identityProofSig}`
    : '';
  return Buffer.from(
    `${normalized.id}|${normalized.from}|${deviceId}|${messageToken}|${messageProvider}|${voipToken}|${platform}|${appVersion}${identitySuffix}|${normalized.ts}`,
    'utf8',
  );
}

function buildUnregisterSignaturePayload(body, normalized) {
  return buildUnregisterPayload(body, normalized, {
    normalizeToken: normalizeTokenInput,
    invalidMessage: 'invalid unregister fields',
  });
}

function buildSelfCheckSignaturePayload(body, normalized) {
  const userId = normalizeUserId(body.userId);
  const deviceId = normalizeDeviceId(body.deviceId);
  const token = normalizeStringValue(body.token, 4096);
  const provider = normalizeStringValue(body.messageProvider, 16)?.toLowerCase();
  const checkId = normalizeStringValue(body.checkId, 256);
  const ephemeralPublicKey = normalizeStringValue(body.ephemeralPublicKey, 256);
  const ciphertext = normalizeStringValue(body.ciphertext, 8192);
  const expiresAt = Number.parseInt(String(body.expiresAt), 10);
  if (!userId || !deviceId || !token || !provider || !checkId || !ephemeralPublicKey || !ciphertext || !Number.isFinite(expiresAt) || normalized.from !== userId) {
    throw new Error('invalid self check fields');
  }
  return Buffer.from(`${normalized.id}|${normalized.from}|${deviceId}|${token}|${provider}|${checkId}|${ephemeralPublicKey}|${ciphertext}|${expiresAt}|${normalized.ts}`, 'utf8');
}

function buildUnregisterPayload(body, normalized, { normalizeToken, invalidMessage }) {
  const userId = normalizeUserId(body.userId);
  const deviceId = normalizeDeviceId(body.deviceId);
  const token = normalizeToken(body.token);
  if (!userId || !deviceId || !token) {
    throw new Error(invalidMessage);
  }
  if (normalized.from !== userId) {
    throw new Error('from must match userId');
  }
  return Buffer.from(
    `${normalized.id}|${normalized.from}|${deviceId}|${token}|${normalized.ts}`,
    'utf8',
  );
}

function buildPushPassthroughData(body, {
  fallbackType,
  fallbackTs = Date.now(),
  excludeKeys = [],
} = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const excluded = new Set([
    'id',
    'from',
    'sig',
    'signingPub',
    ...excludeKeys,
  ]);
  const data = {};
  for (const [key, value] of Object.entries(source)) {
    if (excluded.has(key) || value == null) {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      data[key] = String(value);
      continue;
    }
    try {
      data[key] = JSON.stringify(value);
    } catch (_) {}
  }
  if (!data.type && fallbackType) {
    data.type = fallbackType;
  }
  if (!data.ts) {
    data.ts = String(fallbackTs);
  }
  return data;
}

function getObjectField(body, key) {
  return body?.[key] && typeof body[key] === 'object'
    ? body[key]
    : null;
}

function validateKeyHint(payload, res, operationId) {
  const reason = keyHintValidationError(payload);
  if (!reason) return true;
  protocolEvent('push', 'validation', 'failed', reason, operationId);
  res.status(400).json({ error: 'invalid_payload' });
  return false;
}

function normalizeRecipients(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => normalizeUserId(item)).filter(Boolean))].sort()
    : [];
}

function normalizeJsonValue(value) {
  if (value == null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }
  if (typeof value === 'object') {
    const sortedKeys = Object.keys(value).sort();
    const normalized = {};
    for (const key of sortedKeys) {
      const trimmedKey = String(key).trim();
      if (!trimmedKey) {
        continue;
      }
      const normalizedValue = normalizeJsonValue(value[key]);
      if (normalizedValue !== null && normalizedValue !== undefined) {
        normalized[trimmedKey] = normalizedValue;
      }
    }
    return normalized;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value);
}

function normalizeNotification(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const title = normalizeStringValue(value.title, 128);
  const body = normalizeStringValue(value.body, 512);
  if (!title && !body) {
    return null;
  }
  return {
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
  };
}

function normalizeDelivery(value) {
  const delivery = value && typeof value === 'object' ? value : {};
  return {
    standard: delivery.standard !== false,
    voip: delivery.voip === true,
  };
}

function notificationMuteForPayload(payload, senderUserId) {
  if (!payload || typeof payload !== 'object') return null;
  const groupId = normalizeStringValue(payload.groupId, 128);
  switch (payload.type) {
    case 'direct_update':
      return { channel: 'mutedMessagePeerIds', targetId: senderUserId };
    case 'group_update':
      return groupId ? { channel: 'mutedMessageGroupIds', targetId: groupId } : null;
    case 'call_invite':
      if (payload.callAction === 'end' || payload.mediaType === 'end') return null;
      return groupId
        ? { channel: 'mutedCallGroupIds', targetId: groupId }
        : { channel: 'mutedCallPeerIds', targetId: senderUserId };
    default:
      return null;
  }
}

function normalizePeerIdList(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => normalizePeerId(item)).filter(Boolean))].sort()
    : [];
}

function normalizeAccessPolicySnapshot(body) {
  if (!body || typeof body !== 'object') return null;
  const userId = normalizeUserId(body.userId || body.peerId);
  const policyVersion = Number.parseInt(String(body.policyVersion ?? '0'), 10);
  const updatedAt = normalizeTimestamp(body.updatedAt) || new Date().toISOString();
  const snapshotHash = normalizeStringValue(body.snapshotHash, 256) || '';
  const policySchemaVersion = Number.parseInt(String(body.policySchemaVersion ?? '1'), 10);
  if (!userId || !Number.isFinite(policyVersion) || policyVersion < 0) return null;
  if (!Number.isFinite(policySchemaVersion) || policySchemaVersion < 1 || policySchemaVersion > 2) return null;
  return {
    userId,
    allowMessagesOnlyFromContacts: body.allowMessagesOnlyFromContacts === true,
    contactPeerIds: normalizePeerIdList(body.contactPeerIds),
    blockedPeerIds: normalizePeerIdList(body.blockedPeerIds),
    policySchemaVersion,
    mutedMessagePeerIds: policySchemaVersion >= 2 ? normalizePeerIdList(body.mutedMessagePeerIds) : [],
    mutedMessageGroupIds: policySchemaVersion >= 2 ? normalizePeerIdList(body.mutedMessageGroupIds) : [],
    mutedCallPeerIds: policySchemaVersion >= 2 ? normalizePeerIdList(body.mutedCallPeerIds) : [],
    mutedCallGroupIds: policySchemaVersion >= 2 ? normalizePeerIdList(body.mutedCallGroupIds) : [],
    policyVersion,
    updatedAt,
    snapshotHash,
  };
}

function buildAccessPolicySignaturePayload(body, normalized) {
  const snapshot = normalizeAccessPolicySnapshot(body);
  if (!snapshot) {
    throw new Error('invalid access policy fields');
  }
  if (normalized.from !== snapshot.userId) {
    throw new Error('from must match userId');
  }
  const legacyPayload = `${normalized.id}|${normalized.from}|${snapshot.userId}|${snapshot.allowMessagesOnlyFromContacts}|`
      + `${JSON.stringify(snapshot.contactPeerIds)}|${JSON.stringify(snapshot.blockedPeerIds)}|`
      + `${snapshot.policyVersion}|${snapshot.updatedAt}|${snapshot.snapshotHash}`;
  const payload = snapshot.policySchemaVersion >= 2
    ? `${legacyPayload}|2|${JSON.stringify(snapshot.mutedMessagePeerIds)}|${JSON.stringify(snapshot.mutedMessageGroupIds)}|${JSON.stringify(snapshot.mutedCallPeerIds)}|${JSON.stringify(snapshot.mutedCallGroupIds)}|${normalized.ts}`
    : `${legacyPayload}|${normalized.ts}`;
  return Buffer.from(payload, 'utf8');
}

function buildPushEventSignaturePayload(body, normalized) {
  const senderUserId = normalizeUserId(body.senderUserId);
  const recipients = normalizeRecipients(body.recipientUserIds);
  const payload = normalizeJsonValue(body.payload);
  const notification = normalizeNotification(body.notification);
  const delivery = normalizeDelivery(body.delivery);
  if (!senderUserId || recipients.length === 0 || !payload || typeof payload !== 'object') {
    throw new Error('invalid push event fields');
  }
  if (normalized.from !== senderUserId) {
    throw new Error('from must match senderUserId');
  }
  return Buffer.from(
    `${normalized.id}|${normalized.from}|${recipients.join(',')}|${JSON.stringify(payload)}|`
      + `${JSON.stringify(notification || {})}|${delivery.standard}|${delivery.voip}|${normalized.ts}`,
    'utf8',
  );
}

function buildModerationReportSignaturePayload(body, normalized) {
  const report = normalizeModerationReport(body);
  if (!report) {
    throw new Error('invalid moderation report fields');
  }
  if (normalized.from !== report.reporterPeerId) {
    throw new Error('from must match reporterPeerId');
  }
  return Buffer.from(
    `${normalized.id}|${normalized.from}|${report.reportedPeerId}|${report.reason}|`
      + `${report.type}|${report.contentEncrypted}|${JSON.stringify(report.encryptedContent || {})}|${normalized.ts}`,
    'utf8',
  );
}

function buildModerationAppealSignaturePayload(body, normalized) {
  const peerId = normalizePeerId(body?.peerId || body?.reportedPeerId);
  const text = normalizeStringValue(body?.text || body?.message, 4096);
  if (!peerId || !text) {
    throw new Error('invalid moderation appeal fields');
  }
  if (normalized.from !== peerId) {
    throw new Error('from must match peerId');
  }
  return Buffer.from(
    `${normalized.id}|${normalized.from}|${peerId}|${text}|${normalized.ts}`,
    'utf8',
  );
}

app.get('/health', async (_req, res) => {
  dedup.cleanup();
  signedRequests.cleanupSignedRequestIds();
  res.json({
    ok: true,
    source: sourceMetadata,
    providers: {
      fcmConfigured: Boolean(FCM_PROJECT_ID),
      apnsVoipConfigured: pushProviders.isApnsVoipConfigured(),
      apnsVoipTopicConfigured: Boolean(pushProviders.normalizeApnsVoipTopic(APNS_VOIP_TOPIC)),
      apnsAlertConfigured: pushProviders.isApnsAlertConfigured(),
      apnsAlertTopicConfigured: Boolean(pushProviders.normalizeApnsAlertTopic(APNS_MESSAGES_TOPIC)),
      apnsUseSandbox: APNS_USE_SANDBOX,
    },
    security: {
      bearerEnabled: Boolean(API_TOKEN),
    },
    dedup: {
      ttlSeconds: DEDUP_TTL_SECONDS,
      cacheSize: dedup.cache.size,
    },
    signature: {
      requiredForWrite: true,
      skewSeconds: SIGNATURE_SKEW_SECONDS,
      signedIdTtlSeconds: SIGNED_ID_TTL_SECONDS,
      replayCacheSize: signedRequests.replayCacheSize(),
    },
    identityBindings: {
      verifiedPeers: await observability.peerIdentityBindingCount(),
      mode: 'soft',
    },
    accessPolicy: {
      missingSnapshotMode: PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE,
    },
    routingAuthority: {
      ready: routingAuthority.ready,
      activeKeyId: routingAuthority.activeKeyId,
    },
    devices: deviceRegistry.stats(),
    ts: Date.now(),
  });
});

app.get('/metrics', async (_req, res) => {
  dedup.cleanup();
  signedRequests.cleanupSignedRequestIds();
  const body = await observability.metrics({
    ...deviceRegistry.maps,
    dedupCache: dedup.cache,
    signedRequestReplayCacheSize: signedRequests.replayCacheSize(),
  });
  res.type('text/plain; version=0.0.4; charset=utf-8').send(body);
});

app.get('/.well-known/peerlink-source', (_req, res) => {
  res.json(sourceMetadata);
});

app.get('/routing/descriptor', (_req, res) => {
  if (!routingAuthority.ready || !routingAuthority.descriptor) {
    return res.status(404).json({ error: 'routing_authority_unavailable' });
  }
  res.set('Cache-Control', 'public, max-age=300');
  return res.json(routingAuthority.descriptor);
});


registerModerationRoutes({
  app,
  requireSignedRequest,
  requireAdminAuth,
  buildModerationReportSignaturePayload,
  buildModerationAppealSignaturePayload,
  enforcePeerIdentityBinding,
  observability,
  signModerationStatus,
  notifyModerationPolicy,
  normalizeModerationReport,
  normalizeModerationStatus,
  normalizeModerationAction,
  normalizePeerId,
  normalizeStringValue,
  positiveInt,
});

app.post('/send', requireAuth, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ error: 'invalid body' });
  }
  const token = normalizeTokenInput(body.token);
  if (!token) {
    return res.status(400).json({ error: 'invalid token' });
  }
  const operationId = crypto.randomUUID();
  if (!validateKeyHint(body.data, res, operationId)) return;
  const keyWake = isGroupKeyWake(body.data);
  const dedupResult = dedup.tryAcquire(body);
  if (dedupResult.deduped) {
    if (keyWake) protocolEvent('push', 'dispatch', 'skipped', 'duplicate_wake', operationId);
    observability.recordPushEvent({ payload: body.data, delivery: { standard: true, voip: false }, deduped: true });
    return res.json({ ok: true, provider: 'fcm', deduped: true });
  }
  observability.recordPushEvent({ payload: body.data, delivery: { standard: true, voip: false } });
  try {
    if (keyWake) protocolEvent('push', 'dispatch', 'started', 'silent_group_key_wake', operationId);
    const result = await measurePushDelivery(
      { payload: body.data, deliveryName: 'standard', provider: 'fcm' },
      () => pushProviders.sendFcm({
        token,
        data: body.data,
        notification: keyWake ? undefined : body.notification,
        android: keyWake ? { priority: 'HIGH' } : body.android,
        ...(keyWake ? { apns: backgroundApnsConfig() } : {}),
      }),
    );
    observability.recordPushResult({
      payload: body.data,
      deliveryName: 'standard',
      provider: result.provider,
      sent: 1,
      failed: 0,
    });
    if (keyWake) protocolEvent('push', 'delivery', 'ok', 'silent_group_key_wake', operationId);
    return res.json({ ok: true, provider: result.provider });
  } catch (error) {
    if (keyWake) protocolEvent('push', 'delivery', 'failed', 'provider_failure', operationId);
    observability.recordPushResult({
      payload: body.data,
      deliveryName: 'standard',
      provider: 'fcm',
      sent: 0,
      failed: 1,
    });
    return res.status(502).json({
      ok: false,
      error: 'push_send_failed',
      detail: error instanceof Error ? error.message : String(error),
      provider: 'fcm',
    });
  }
});

registerDeviceRoutes({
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
  sendSelfCheck: async ({ provider, token, checkId, ephemeralPublicKey, ciphertext, expiresAt }) => {
    const payload = { type: 'push_self_check_v1', checkId, ephemeralPublicKey, ciphertext, expiresAt: String(expiresAt) };
    if (provider === 'apns') {
      await pushProviders.sendApnsBackground({ token, topic: APNS_MESSAGES_TOPIC, payload: { aps: { 'content-available': 1 }, ...payload } });
      return;
    }
    await pushProviders.sendFcm({ token, data: payload });
  },
});

app.post('/events/push', requireAuth, requireSignedRequest(buildPushEventSignaturePayload), async (req, res) => {
  const senderUserId = normalizeUserId(req.body?.senderUserId);
  const recipientUserIds = normalizeRecipients(req.body?.recipientUserIds);
  const payload = normalizeJsonValue(req.body?.payload);
  const operationId = crypto.randomUUID();
  if (!validateKeyHint(req.body?.payload, res, operationId) || !validateKeyHint(payload, res, operationId)) return;
  if (payload?.keyVersion !== undefined) payload.keyVersion = Number(payload.keyVersion);
  const keyWake = isGroupKeyWake(payload);
  const requestedNotification = normalizeNotification(req.body?.notification);
  const visibleChatMessage = isVisibleChatMessagePush({
    payload,
    notification: requestedNotification,
  });
  // Push transports only a client-declared, allow-listed chat alert. Every
  // service event, including legacy group controls, is forced to data-only.
  const notification = visibleChatMessage ? requestedNotification : null;
  const delivery = normalizeDelivery(req.body?.delivery);
  if (delivery.voip && !allowsVoipDelivery(payload)) {
    delivery.voip = false;
    console.info('[push][event] stage=dispatch result=skipped reason_code=voip_requires_call_invite');
  }
  if (!senderUserId || recipientUserIds.length === 0 || !payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'invalid_payload' });
  }
  const binding = await enforcePeerIdentityBinding({
    peerId: senderUserId,
    signingPubB64: req.body.signingPub,
    source: 'events_push',
  });
  if (!binding.ok) {
    return res.status(401).json({ error: binding.error });
  }
  if (await observability.isPeerBanned(senderUserId)) {
    return res.status(403).json({ error: 'peer_banned' });
  }
  const moderationAllowedRecipients = await observability.filterAllowedPeers(recipientUserIds);
  if (moderationAllowedRecipients.allowed.length === 0) {
    return res.status(403).json({
      ok: false,
      error: 'all_recipients_banned',
      bannedRecipients: moderationAllowedRecipients.banned,
    });
  }
  const isAccessFilteredEvent = requiresAccessPolicy({ payload });
  const notificationMute = notificationMuteForPayload(payload, senderUserId);
  const accessAllowedRecipients = isAccessFilteredEvent
    ? await observability.filterByAccessPolicy({
        senderUserId,
        recipientUserIds: moderationAllowedRecipients.allowed,
        notificationMute,
        missingSnapshotMode: PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE,
      })
    : { allowed: moderationAllowedRecipients.allowed, dropped: [], decisions: [] };
  if (isAccessFilteredEvent) {
    console.log('[push][access-policy][decisions]', {
      allowed: accessAllowedRecipients.allowed.length,
      dropped: accessAllowedRecipients.dropped.length,
    });
  }
  if (accessAllowedRecipients.allowed.length === 0) {
    const mutedOnly = accessAllowedRecipients.dropped.length > 0 &&
      accessAllowedRecipients.dropped.every((item) => item.reason.startsWith('muted_'));
    if (mutedOnly) {
      return res.json({
        ok: true,
        suppressed: true,
        recipients: 0,
        bannedRecipients: moderationAllowedRecipients.banned,
        droppedRecipients: accessAllowedRecipients.dropped,
        sent: 0,
        failed: 0,
      });
    }
    return res.status(403).json({
      ok: false,
      error: 'all_recipients_filtered',
      bannedRecipients: moderationAllowedRecipients.banned,
      droppedRecipients: accessAllowedRecipients.dropped,
    });
  }
  const dedupBody = buildPushEventDedupBody({
    senderUserId,
    payload,
  });
  const dedupResult = dedup.tryAcquire(dedupBody);
  if (dedupResult.deduped) {
    if (keyWake) protocolEvent('push', 'dispatch', 'skipped', 'duplicate_wake', operationId);
    observability.recordPushEvent({ payload, delivery, deduped: true });
    return res.json({ ok: true, deduped: true, sent: 0, failed: 0 });
  }
  const wakeScope = controlWakeScope(senderUserId, accessAllowedRecipients.allowed, payload);
  const wakePool = wakeScope && observability.dbReady ? observability.pool : null;
  let wakeClaim;
  if (wakeScope && !wakePool) {
    protocolEvent('push', 'admission', 'deferred', 'wake_storage_unavailable', operationId, 'push_control_wake');
  }
  if (wakePool) {
    try {
      wakeClaim = await acquireControlWake(wakePool, wakeScope);
    } catch {
      protocolEvent('push', 'admission', 'deferred', 'wake_storage_unavailable', operationId, 'push_control_wake');
    }
    if (wakeClaim?.coalesced) {
      // The durable lease owns the window. Keep no independent local lease
      // that could outlive a provider failure in the process doing the send.
      dedup.release(dedupResult);
      protocolEvent('push', 'admission', 'skipped', 'duplicate_wake', operationId, 'push_control_wake');
      observability.recordPushEvent({ payload, delivery, deduped: true });
      return res.json({ ok: true, deduped: true, sent: 0, failed: 0 });
    }
  }
  observability.recordPushEvent({ payload, delivery });
  const standardTargets = delivery.standard
    ? deviceRegistry.getActiveTokensForUsers(accessAllowedRecipients.allowed)
    : [];
  const voipTargets = delivery.voip
    ? deviceRegistry.getActiveVoipTokensForUsers(accessAllowedRecipients.allowed)
    : [];
  console.log('[push][event][targets]', {
    delivery,
    standardTargets: standardTargets.length,
    voipTargets: voipTargets.length,
  });
  if (keyWake) protocolEvent('push', 'dispatch', 'started', 'silent_group_key_wake', operationId);
  const voipTopic = delivery.voip ? pushProviders.normalizeApnsVoipTopic(APNS_VOIP_TOPIC) : null;
  let standardSent = 0;
  let standardFailed = 0;
  for (const target of standardTargets) {
    try {
      const platform = (target.platform || '').toLowerCase();
      const isCallInvite = payload.type === 'call_invite';
      const isMessageUpdate = payload.type === 'direct_update' || payload.type === 'group_update';
      const isAccessFilteredTarget = isAccessFilteredEvent;
      const isAndroidTarget = platform === 'android';
      const isIosTarget = platform === 'ios';
      const isAppleTarget = platform === 'ios' || platform === 'macos';
      const useNativeMessageFilter = visibleChatMessage && isAndroidTarget;
      const iosMessageMode = iosMessagePushMode({
        payload,
        platform,
        visibleChatMessage,
      });
      const useIosAlertWithBackgroundWake =
        iosMessageMode === 'alert_background';
      const useIosBackgroundOnly = iosMessageMode === 'background' || (keyWake && isAppleTarget);
      const provider = (target.messageProvider || 'fcm').toLowerCase();
      const effectiveNotification = notification;
      const hasNotificationText = Boolean(effectiveNotification?.title || effectiveNotification?.body);
      const targetPolicy = isAccessFilteredTarget
        ? await observability.decideAccessPolicy({
            recipientUserId: target.userId,
            senderUserId,
            notificationMute,
            missingSnapshotMode: PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE,
          })
        : { allowed: true, reason: 'not_applicable' };
      if (!targetPolicy.allowed) {
        console.log(
          `[push] standard send skipped reason=policy_${targetPolicy.reason}`,
        );
        continue;
      }
      const hasVoipTokenForDevice = isCallInvite && isAppleTarget && delivery.voip && voipTopic
        ? deviceRegistry.hasActiveVoipTokenForDevice({
            userId: target.userId,
            deviceId: target.deviceId,
          })
        : false;
      if (hasVoipTokenForDevice) {
        console.log(
          `[push] standard call skip sender=${senderUserId} userId=${target.userId} deviceId=${target.deviceId} platform=${platform} reason=voip_token_registered`,
        );
        continue;
      }
      if (provider === 'apns') {
        const apnsTopic = pushProviders.normalizeApnsAlertTopic(APNS_MESSAGES_TOPIC);
        if (!apnsTopic) {
          throw new Error('apns messages topic is not configured');
        }
        await measurePushDelivery(
          { payload, deliveryName: 'standard', provider },
          () => useIosBackgroundOnly || keyWake
            ? pushProviders.sendApnsBackground({
                token: target.token,
                topic: apnsTopic,
                payload: {
                  ...payload,
                  aps: {
                    'content-available': 1,
                  },
                },
              })
            : pushProviders.sendApnsAlert({
                token: target.token,
                topic: apnsTopic,
                payload: {
                  aps: {
                    ...(hasNotificationText
                      ? {
                          alert: {
                            ...(effectiveNotification?.title ? { title: effectiveNotification.title } : {}),
                            ...(effectiveNotification?.body ? { body: effectiveNotification.body } : {}),
                          },
                          sound: 'default',
                          badge: 1,
                          'mutable-content': 1,
                          ...(useIosAlertWithBackgroundWake
                            ? { 'content-available': 1 }
                            : {}),
                        }
                      : {
                          'content-available': 1,
                        }),
                  },
                  ...payload,
                },
              }),
        );
      } else {
        await measurePushDelivery(
          { payload, deliveryName: 'standard', provider },
          () => pushProviders.sendFcm({
            token: target.token,
            ...(hasNotificationText &&
              !useNativeMessageFilter &&
              !useIosAlertWithBackgroundWake
              ? {
                  notification: {
                    ...(effectiveNotification?.title ? { title: effectiveNotification.title } : {}),
                    ...(effectiveNotification?.body ? { body: effectiveNotification.body } : {}),
                  },
                  ...(isMessageUpdate
                    ? {
                        apns: {
                          mutableContent: true,
                        },
                      }
                    : {}),
                }
              : {}),
            ...(!hasNotificationText || (isMessageUpdate && isAndroidTarget)
              ? {
                  android: {
                    priority: 'HIGH',
                  },
                }
              : {}),
            ...(useIosAlertWithBackgroundWake
              ? {
                  apns: {
                    headers: {
                      'apns-push-type': 'alert',
                      'apns-priority': '10',
                    },
                    payload: {
                      aps: {
                        alert: {
                          ...(effectiveNotification?.title
                            ? { title: effectiveNotification.title }
                            : {}),
                          ...(effectiveNotification?.body
                            ? { body: effectiveNotification.body }
                            : {}),
                        },
                        sound: 'default',
                        badge: 1,
                        'mutable-content': 1,
                        'content-available': 1,
                      },
                    },
                  },
                }
              : useIosBackgroundOnly
                ? {
                    apns: backgroundApnsConfig(),
                  }
                : {}),
            data: {
              ...payload,
            },
          }),
        );
      }
      standardSent += 1;
      observability.recordPushResult({
        payload,
        deliveryName: 'standard',
        provider,
        sent: 1,
        failed: 0,
      });
      console.log(
        `[push] standard send ok provider=${provider}`,
      );
    } catch (error) {
      standardFailed += 1;
      observability.recordPushResult({
        payload,
        deliveryName: 'standard',
        provider: (target.messageProvider || 'fcm').toLowerCase(),
        sent: 0,
        failed: 1,
      });
      console.warn('[push] standard send failed reason_code=provider_failure');
      if (shouldInvalidateMessageToken(error)) {
        const invalidated = await deviceRegistry.unregisterDevice({
          userId: target.userId,
          deviceId: target.deviceId,
          token: target.token,
        });
        console.warn('[push][event][message_invalidate]', {
          provider: (target.messageProvider || 'fcm').toLowerCase(),
          invalidated,
        });
      }
    }
  }
  let voipSent = 0;
  let voipFailed = 0;
  if (voipTopic) {
    for (const target of voipTargets) {
      try {
        await measurePushDelivery(
          { payload, deliveryName: 'voip', provider: 'apns' },
          () => pushProviders.sendApnsVoip({
            token: target.token,
            topic: voipTopic,
            payload: {
              aps: {
                'content-available': 1,
              },
              ...payload,
            },
          }),
        );
        voipSent += 1;
        observability.recordPushResult({
          payload,
          deliveryName: 'voip',
          provider: 'apns',
          sent: 1,
          failed: 0,
        });
        console.log(
          `[push] voip send ok sender=${senderUserId} userId=${target.userId} deviceId=${target.deviceId}`,
        );
      } catch (error) {
        voipFailed += 1;
        observability.recordPushResult({
          payload,
          deliveryName: 'voip',
          provider: 'apns',
          sent: 0,
          failed: 1,
        });
        if (shouldInvalidateVoipToken(error)) {
          const invalidated = await deviceRegistry.unregisterVoipDevice({
            userId: target.userId,
            deviceId: target.deviceId,
            token: target.token,
          });
          console.warn('[push][event][voip_invalidate]', {
            userId: target.userId,
            deviceId: target.deviceId,
            voipTokenTail: target.token.slice(-8),
            invalidated,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        console.warn(
          `[push] voip send failed sender=${senderUserId} userId=${target.userId} deviceId=${target.deviceId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
  const sent = standardSent + voipSent;
  const failed = standardFailed + voipFailed;
  if (wakeScope) {
    const result = failed ? (sent ? 'deferred' : 'failed') : sent ? 'ok' : 'skipped';
    const reason = failed ? (sent ? 'provider_partial_failure' : 'provider_failure') : sent ? 'provider_accepted' : 'no_targets';
    protocolEvent('push', 'completion', result, reason, operationId, 'push_control_wake');
  }
  if (wakeScope && sent === 0) {
    dedup.release(dedupResult);
    try {
      if (wakePool) await releaseControlWake(wakePool, wakeClaim);
    } catch {
      protocolEvent('push', 'recovery', 'deferred', 'wake_storage_unavailable', operationId, 'push_control_wake');
    }
  }
  if (keyWake) {
    protocolEvent('push', 'delivery', failed ? 'failed' : sent ? 'ok' : 'skipped',
      failed ? 'provider_failure' : sent ? 'silent_group_key_wake' : 'no_targets', operationId);
  }
  const result = {
    ok: true,
    provider: delivery.voip ? 'mixed' : 'standard',
    deduped: false,
    recipients: accessAllowedRecipients.allowed.length,
    bannedRecipients: moderationAllowedRecipients.banned,
    droppedRecipients: accessAllowedRecipients.dropped,
    devices: standardTargets.length + voipTargets.length,
    sent,
    failed,
    details: {
      standard: { sent: standardSent, failed: standardFailed },
      voip: { sent: voipSent, failed: voipFailed },
    },
  };
  if (sent === 0 && failed > 0) {
    return res.status(502).json({
      ...result,
      ok: false,
      error: 'push_send_failed',
    });
  }
  return res.json(result);
});

app.listen(PORT, () => {
  console.log(`[push] listening on :${PORT}`);
  console.log(
    `[push] config bearer=${Boolean(API_TOKEN)} fcmProject=${FCM_PROJECT_ID || '-'} dedupTtl=${DEDUP_TTL_SECONDS}s`,
  );
});
