// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_LIVE_ROSTER_SIGNATURES = 256;
export const rosterHash = (value) => createHash('sha256').update(value).digest('hex');
export class RosterStorageError extends Error {
  constructor(reason, cause) {
    super(reason, { cause });
    this.reason = reason;
  }
}

function assertSnapshot(condition) {
  if (!condition) throw new RosterStorageError('invalid_roster_snapshot');
}

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isKey = (value) => typeof value === 'string' &&
  Buffer.from(value, 'base64').length === 32 && Buffer.from(value, 'base64').toString('base64') === value;
const optional = (value, validate) => value === undefined || validate(value);

function validateWrite(write) {
  return isObject(write) && isDigest(write.signatureId) &&
    ((write.operationKey === undefined && write.operationDigest === undefined) ||
      (isDigest(write.operationKey) && isDigest(write.operationDigest)));
}

export function validateRosterRow(groupId, row) {
  assertSnapshot(typeof groupId === 'string' && isObject(row));
  assertSnapshot(optional(row.expiredAtMs, isTime) && optional(row.updatedAtMs, isTime));
  assertSnapshot(optional(row.ownerPeerId, (value) => typeof value === 'string') &&
    optional(row.ownerSigningKey, isKey) && optional(row.ownerDelegationVersion, isTime) &&
    optional(row.ownerGrantScope, isDigest) && optional(row.provisional, (value) => typeof value === 'boolean'));
  if (row.expiredAtMs === undefined || row.memberPeerIds !== undefined) {
    assertSnapshot(Array.isArray(row.memberPeerIds) &&
      row.memberPeerIds.every((peer) => typeof peer === 'string') &&
      new Set(row.memberPeerIds).size === row.memberPeerIds.length);
  }
  if (row.expiredAtMs === undefined) {
    assertSnapshot(isTime(row.updatedAtMs) && row.memberPeerIds.includes(row.ownerPeerId));
  }
  if (row.adminDelegations !== undefined) {
    assertSnapshot(isObject(row.adminDelegations) && Object.values(row.adminDelegations).every((grant) =>
      isObject(grant) && typeof grant.ownerSig === 'string' &&
      Buffer.from(grant.ownerSig, 'base64').length === 64 &&
      isTime(grant.delegationVersion) && isTime(grant.expiresAtMs) && optional(grant.policyDigest, isDigest)));
  }
  assertSnapshot(optional(row.lastRosterWrite, (write) =>
    validateWrite(write) && isDigest(write.grantDigest) && optional(write.grantPolicyDigest, isDigest)));
  if (row.recentRosterWrites !== undefined) {
    assertSnapshot(Array.isArray(row.recentRosterWrites) &&
      row.recentRosterWrites.length <= MAX_LIVE_ROSTER_SIGNATURES &&
      row.recentRosterWrites.every((write) => validateWrite(write) && isTime(write.expiresAtMs)));
    const operationKeys = row.recentRosterWrites.map((write) => write.operationKey).filter(Boolean);
    assertSnapshot(new Set(row.recentRosterWrites.map((write) => write.signatureId)).size ===
      row.recentRosterWrites.length && new Set(operationKeys).size === operationKeys.length);
  }
}

export function canonicalRosterRow(row) {
  return JSON.stringify(row, (_key, value) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
}

// Stream the old top-level array. JSON.parse validates each entry, and the framing
// below bounds memory to one group regardless of the total snapshot size.
export function readRosterSnapshot(filename, visit) {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const fd = fs.openSync(filename, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let state = 'start';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let parts = [];
  let count = 0;
  function parseChunk(chunk) {
    let start = depth ? 0 : -1;
    for (let index = 0; index < chunk.length; index += 1) {
      const char = chunk[index];
      if (depth) {
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === '[' || char === '{') depth += 1;
        else if (char === ']' || char === '}') depth -= 1;
        if (depth) continue;
        parts.push(chunk.slice(start, index + 1));
        let entry;
        try {
          entry = JSON.parse(parts.join(''));
        } catch (error) {
          throw new RosterStorageError('invalid_roster_snapshot', error);
        }
        parts = [];
        assertSnapshot(Array.isArray(entry) && entry.length === 2);
        validateRosterRow(...entry);
        visit(...entry);
        count += 1;
        state = 'separator';
        continue;
      }
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue;
      if (state === 'start' && char === '[') state = 'first';
      else if ((state === 'first' || state === 'separator') && char === ']') state = 'done';
      else if (state === 'separator' && char === ',') state = 'entry';
      else if ((state === 'first' || state === 'entry') && char === '[') {
        depth = 1;
        start = index;
      } else assertSnapshot(false);
    }
    if (depth) parts.push(chunk.slice(start));
  }
  try {
    let size;
    while ((size = fs.readSync(fd, buffer)) > 0) {
      const bytes = buffer.subarray(0, size);
      hash.update(bytes);
      parseChunk(decoder.decode(bytes, { stream: true }));
    }
    parseChunk(decoder.decode());
    assertSnapshot(state === 'done' && depth === 0);
    return { count, digest: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

export function syncFile(filename) {
  const fd = fs.openSync(filename, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function durableRosterFile(filename, write) {
  const temporary = `${filename}.pending`;
  // The caller holds exclusive ownership. A killed writer can leave this file.
  fs.rmSync(temporary, { force: true });
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    write(fd, temporary);
    fs.fsyncSync(fd);
    fs.renameSync(temporary, filename);
    syncFile(path.dirname(filename));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}
