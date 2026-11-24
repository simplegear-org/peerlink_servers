// SPDX-License-Identifier: AGPL-3.0-only

const VISIBLE_CHAT_NOTIFICATION_BODIES = new Set([
  'text',
  'photo',
  'video',
  'voice',
  'location',
  'file',
]);

export function isSilentWakeUp(payload) {
  return payload?.wakeUpOnly === true || payload?.wakeUpOnly === 'true';
}

export function isGroupKeyWake(payload) {
  return payload?.keyVersion !== undefined && isSilentWakeUp(payload) &&
    (payload.type === 'direct_update' || payload.type === 'group_update');
}

// The optional extension carries routing metadata only. The legacy open
// payload contract remains available to clients which omit the extension.
const keyHintFields = new Set([
  'type', 'purpose', 'schemaVersion', 'senderUserId', 'directPeerId', 'groupId',
  'lastSeq', 'wakeUpOnly', 'keyVersion', 'relay', 'servers',
]);
const stringList = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const textField = value => typeof value === 'string';
function matchesFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, entry]) => Object.hasOwn(fields, key) && fields[key](entry));
}
const relayFields = {
  serverId: textField, servers: stringList, scopeKind: textField, blobId: textField, relayMessageId: textField,
};
const serverFields = {
  bootstrap: stringList, relay: stringList, push: stringList,
  turn: value => Array.isArray(value) && value.every(entry => matchesFields(entry, {
    url: textField, username: textField, password: textField, priority: Number.isSafeInteger,
  })),
};
function routingFieldsValid(value, fields) {
  if (typeof value !== 'string') return matchesFields(value, fields);
  try {
    return matchesFields(JSON.parse(value), fields);
  } catch {
    return false;
  }
}

export function keyHintValidationError(payload) {
  if (!payload || !Object.hasOwn(payload, 'keyVersion')) return null;
  const raw = payload.keyVersion;
  // PeerLink's signed PushApiClient stringifies scalar values before signing.
  const version = typeof raw === 'string' && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : raw;
  if (!Number.isSafeInteger(version) || version <= 0) return 'malformed_key_version';
  if (typeof payload.groupId !== 'string' || !payload.groupId.trim() ||
      !(payload.type === 'group_update' || isGroupKeyWake(payload)) ||
      Object.keys(payload).some(key => !keyHintFields.has(key))) return 'invalid_key_hint';
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'keyVersion') continue;
    if (key === 'relay' || key === 'servers') {
      if (!routingFieldsValid(value, key === 'relay' ? relayFields : serverFields)) return 'invalid_key_hint';
    } else if (key === 'wakeUpOnly') {
      if (![true, false, 'true', 'false'].includes(value)) return 'invalid_key_hint';
    } else if (typeof value !== 'string') return 'invalid_key_hint';
  }
  return null;
}

export function backgroundApnsConfig() {
  return {
    headers: { 'apns-push-type': 'background', 'apns-priority': '5' },
    payload: { aps: { 'content-available': 1 } },
  };
}

export function isVisibleChatMessagePush({ payload, notification }) {
  if (isSilentWakeUp(payload)) return false;
  if (payload?.type !== 'direct_update' && payload?.type !== 'group_update') {
    return false;
  }
  const body = typeof notification?.body === 'string'
    ? notification.body.trim().toLowerCase()
    : '';
  return VISIBLE_CHAT_NOTIFICATION_BODIES.has(body);
}

export function requiresAccessPolicy({ payload }) {
  if (payload?.type === 'call_invite') return true;
  return !isSilentWakeUp(payload) &&
    (payload?.type === 'direct_update' || payload?.type === 'group_update');
}

function isCallEnd(payload) {
  return payload?.type === 'call_end' ||
    [payload?.callAction, payload?.call_action, payload?.mediaType, payload?.media_type]
      .some(value => typeof value === 'string' && value.trim().toLowerCase() === 'end');
}

export function allowsVoipDelivery(payload) {
  return payload?.type === 'call_invite' && !isCallEnd(payload) && !isSilentWakeUp(payload) &&
    typeof payload.callId === 'string' && payload.callId.trim().length > 0 &&
    typeof payload.callerUserId === 'string' && payload.callerUserId.trim().length > 0;
}


export function iosMessagePushMode({
  payload,
  platform,
  visibleChatMessage,
}) {
  const normalizedPlatform = typeof platform === 'string'
    ? platform.trim().toLowerCase()
    : '';
  const isMessageUpdate =
    payload?.type === 'direct_update' || payload?.type === 'group_update';
  if (normalizedPlatform === 'ios' && isCallEnd(payload)) return 'background';
  if (normalizedPlatform !== 'ios' || !isMessageUpdate) {
    return null;
  }
  return visibleChatMessage ? 'alert_background' : 'background';
}
