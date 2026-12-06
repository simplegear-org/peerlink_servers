// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from 'node:crypto';

// Callers supply protocol constants only. Never attach request fields or errors.
export function protocolEvent(
  component, stage, result, reason_code, operation_id = randomUUID(),
  event_code = component === 'relay' ? 'relay_retention' : 'push_key_hint',
) {
  console.info(JSON.stringify({
    event_code, component, stage, result, reason_code, operation_id,
    level: result === 'failed' ? 'warn' : 'info',
  }));
}
