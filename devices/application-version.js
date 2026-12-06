// SPDX-License-Identifier: AGPL-3.0-only

// Keep the signed wire value unchanged. Only the persisted projection is normalized.
const release = /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}(?:\+(?:0|[1-9][0-9]{0,14}))?$/;

export function normalizeApplicationVersion(value) {
  if (typeof value !== 'string' || value.length > 64) return '';
  const trimmed = value.trim();
  return release.test(trimmed) ? trimmed : '';
}
