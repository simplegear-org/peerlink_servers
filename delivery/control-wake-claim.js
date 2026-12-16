// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from 'node:crypto';
import { isSilentWakeUp } from './notification-policy.js';

const slotCount = 4096;
const claimSeconds = 15;

export function controlWakeScope(sender, recipients, payload) {
  if (!isSilentWakeUp(payload) || payload.purpose !== 'control_wakeup' ||
      payload.type !== 'direct_update' || recipients.length !== 1 ||
      recipients[0] !== payload.directPeerId) return null;
  return JSON.stringify([sender, recipients[0], payload.groupId ?? '', payload.keyVersion ?? null]);
}

// Store at most one lease per slot in the existing Push database. A collision
// takes the process-local path so it cannot coalesce another sender's wake.
export async function acquireControlWake(pool, scope) {
  const hash = createHash('sha256').update(scope).digest();
  const digest = hash.toString('hex');
  const slot = hash.readUInt32BE(0) % slotCount;
  const lease = randomUUID();
  const result = await pool.query(`
    insert into push_control_wake_slots (slot, digest, lease, expires_at)
    values ($1, $2, $3, clock_timestamp() + $4 * interval '1 second')
    on conflict (slot) do update set digest=excluded.digest,
      lease=excluded.lease, expires_at=excluded.expires_at
    where push_control_wake_slots.expires_at <= clock_timestamp()
    returning slot`, [slot, digest, lease, claimSeconds]);
  if (result.rowCount === 1) return { slot, lease, coalesced: false };
  const existing = await pool.query(`
    select 1 from push_control_wake_slots where slot=$1 and digest=$2
      and expires_at > clock_timestamp()`, [slot, digest]);
  return { coalesced: existing.rowCount === 1 };
}

export async function releaseControlWake(pool, claim) {
  if (claim?.lease) {
    await pool.query('delete from push_control_wake_slots where slot=$1 and lease=$2',
      [claim.slot, claim.lease]);
  }
}
