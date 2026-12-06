// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from 'node:crypto';
import { protocolEvent } from '../protocol-events.js';

const releasePattern = String.raw`^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}`;

export const APPLICATION_VERSION_SCHEMA_SQL = String.raw`
create table if not exists push_version_production_targets (
  platform text primary key check (platform in ('ios', 'android')),
  release text not null check (release ~ '${releasePattern}\+(0|[1-9][0-9]{0,14})$')
);

create table if not exists push_version_snapshots (
  bucket_at timestamptz not null,
  activity_days integer not null check (activity_days in (7, 30)),
  measured_at timestamptz not null,
  platform_summary jsonb not null,
  version_distribution jsonb not null,
  primary key (bucket_at, activity_days)
);

create or replace function peerlink_application_versions(days integer, measured_at timestamptz)
returns table (
  platform text, version text, build text, target text, category text,
  active_devices bigint, registered_users bigint, last_seen timestamptz
) language sql stable parallel safe as $$
  with devices as (
    select user_id, last_seen_at,
      case when d.platform in ('ios','android','macos','linux','windows','web')
        then d.platform else 'other' end as platform,
      case when length(d.app_version) <= 64
        and btrim(d.app_version) ~ '${releasePattern}(\+(0|[1-9][0-9]{0,14}))?$'
        then btrim(d.app_version) end as release
    from push_devices d
    where enabled and nullif(message_token, '') is not null
      and last_seen_at between
        measured_at - make_interval(days => case when days = 7 then 7 else 30 end)
        and measured_at
  ), counts as (
    select d.platform, d.release, split_part(d.release, '+', 1) as version,
      nullif(split_part(d.release, '+', 2), '') as build,
      count(*) as active_devices, count(distinct user_id) as registered_users,
      max(last_seen_at) as last_seen
    from devices d group by d.platform, d.release
  )
  select c.platform, c.version, c.build, t.release as target,
    case
      when c.release is null then 'unknown'
      when t.release is null then 'unclassified'
      when c.release = t.release then 'production'
      when string_to_array(c.version, '.')::integer[] <
        string_to_array(split_part(t.release, '+', 1), '.')::integer[] then 'older'
      when string_to_array(c.version, '.')::integer[] >
        string_to_array(split_part(t.release, '+', 1), '.')::integer[] then 'newer'
      when c.build is null then 'unclassified'
      when c.build::bigint < split_part(t.release, '+', 2)::bigint then 'older'
      else 'newer'
    end,
    c.active_devices, c.registered_users, c.last_seen
  from counts c left join push_version_production_targets t using (platform);
$$;
`;

// Each platform's immutable target and active total supply the historical
// adoption denominator, including Unknown registrations on targeted platforms.
const INSERT_SNAPSHOTS = `
with observations as materialized (
  select w.days, d.*
  from (values (7), (30)) w(days)
  cross join lateral peerlink_application_versions(w.days, now()) d
), platforms as (
  select distinct days, platform from observations
  union
  select days, platform from (values (7), (30)) w(days)
    cross join (values ('ios'), ('android')) mobile(platform)
), summary as (
  select p.days, p.platform, t.release as target,
    coalesce(sum(active_devices), 0)::bigint as active,
    coalesce(sum(active_devices) filter (where version is not null), 0)::bigint as known,
    coalesce(sum(active_devices) filter (where category = 'production'), 0)::bigint as production,
    coalesce(sum(active_devices) filter (where category = 'unknown'), 0)::bigint as unknown
  from platforms p left join observations o using (days, platform)
    left join push_version_production_targets t on t.platform = p.platform
  group by p.days, p.platform, t.release
), ranked as (
  select days, platform, version, build, active_devices, category,
    row_number() over (
      partition by days, platform
      order by case when category in ('production', 'unknown') then 0 else 1 end,
        active_devices desc, version, build nulls first
    ) as rank
  from observations
), distribution as (
  select days, platform,
    case when rank > 32 then 'Other versions' else coalesce(version, 'Unknown') end as version,
    case when rank <= 32 then build end as build,
    sum(active_devices)::bigint as active
  from ranked group by 1, 2, 3, 4
)
insert into push_version_snapshots (
  bucket_at, activity_days, measured_at, platform_summary, version_distribution
)
select $1, days, now(),
  (select jsonb_agg(to_jsonb(s) - 'days') from summary s where s.days = w.days),
  coalesce((select jsonb_agg(to_jsonb(d) - 'days') from distribution d where d.days = w.days), '[]'::jsonb)
from (values (7), (30)) w(days)
on conflict do nothing
`;

export async function collectApplicationVersionSnapshot(pool) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("set local statement_timeout = '12s'");
    const { rows: [state] } = await client.query(`
      select pg_try_advisory_xact_lock(1869898090, 1) as locked,
        date_bin(interval '1 hour', now(), timestamptz '2000-01-01 00:00:00+00') as bucket
    `);
    if (!state.locked) {
      await client.query('commit');
      return 'locked';
    }
    const completed = await client.query(
      'select 1 from push_version_snapshots where bucket_at = $1 and activity_days = 30',
      [state.bucket],
    );
    if (completed.rowCount) {
      await client.query('commit');
      return 'current';
    }
    await client.query(
      "delete from push_version_snapshots where bucket_at < $1::timestamptz - interval '4320 hours'",
      [state.bucket],
    );
    await client.query(INSERT_SNAPSHOTS, [state.bucket]);
    await client.query('commit');
    return 'captured';
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export function applicationVersionCollector(pool) {
  let running = false;
  let processedHour;
  return async () => {
    const hour = Math.floor(Date.now() / 3600000);
    if (running || hour === processedHour) return;
    running = true;
    const operationId = randomUUID();
    const event = (result, reasonCode) => protocolEvent(
      'observability', 'persist', result, reasonCode, operationId, 'PUSH_VERSION_SNAPSHOT',
    );
    event('start', 'none');
    try {
      const state = await collectApplicationVersionSnapshot(pool);
      if (state !== 'locked') processedHour = hour;
      event(state === 'locked' ? 'deferred' : 'success', state === 'locked' ? 'collector_busy' : 'none');
    } catch (error) {
      event('failed', error?.code === '57014' ? 'snapshot_query_timeout' : 'snapshot_storage_failure');
    } finally {
      running = false;
    }
  };
}
