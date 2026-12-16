// SPDX-License-Identifier: AGPL-3.0-only

import { exportRelayRoster } from '../relay-roster-storage.js';

const [source, destination, policy, ...extra] = process.argv.slice(2);
if (!source || !destination || extra.length || (policy && !['--require-1.7.21', '--rollback-volume'].includes(policy))) {
  console.error('Usage: node tools/export_relay_roster.js SOURCE_VOLUME DESTINATION [--require-1.7.21|--rollback-volume]');
  process.exitCode = 2;
} else {
  try {
    const { count, digest, changed, compatibleWithPublished121 } = exportRelayRoster(source, destination, {
      requirePublishedCompatibility: policy === '--require-1.7.21',
      rollbackVolume: policy === '--rollback-volume',
    });
    console.info(JSON.stringify({ count, digest, changed, compatibleWithPublished121 }));
  } catch {
    process.exitCode = 1;
  }
}
