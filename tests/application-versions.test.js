// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { normalizeApplicationVersion } from '../devices/application-version.js';
import { createDeviceRegistry } from '../devices/registry.js';
import { PushObservability } from '../observability.js';
import { collectApplicationVersionSnapshot } from '../observability/db/application-versions.js';
import { SCHEMA_SQL } from '../observability/db/schema.js';

const dashboard = JSON.parse(await readFile(new URL(
  '../deploy/push/monitoring/grafana/provisioning/dashboards/peerlink-overview.json',
  import.meta.url,
)));

const dashboardQueries = dashboard.panels.filter((panel) => panel.id >= 25);
const sqlFor = (panelId, days = 30, platform = 'all', grafana = false) =>
  dashboard.panels.find((panel) => panel.id === panelId).targets[0].rawSql
    .replaceAll('${version_activity_days:sqlstring}', `'${days}'`)
    .replaceAll('${version_platform:sqlstring}', `'${platform}'`)
    .replace('$__timeFilter(s.measured_at)', grafana
      ? '$__timeFilter(s.measured_at)'
      : "s.measured_at between now() - interval '90 days' and now()");

const metricNames = [
  'Production release adoption', 'Production share of all registered devices',
  'Production target coverage', 'Version reporting coverage',
];

function assertMetrics(row, expected) {
  for (const [index, name] of metricNames.entries()) {
    const value = row[name];
    assert.notEqual(value, undefined, name);
    if (expected[index] === null) {
      assert.equal(value, null, name);
    } else {
      assert.notEqual(value, null, name);
      assert.ok(Math.abs(Number(value) - expected[index]) < 1e-10,
        `${name}: expected ${expected[index]}, got ${value}`);
    }
  }
}

test('release normalization accepts numeric versions and rejects arbitrary values', () => {
  for (const [raw, expected] of [
    ['4.0.15', '4.0.15'], [' 4.1.0+2026120601 ', '4.1.0+2026120601'],
    ['4.1.0+2026120602', '4.1.0+2026120602'], ['4.1.0+01', ''],
    ['4.1.0+secret', ''], ["1.0.0'; select 1", ''], ['9'.repeat(65), ''],
    ['4.1.0+9999999999999999', ''], [null, ''], [undefined, ''], [{}, ''],
  ]) {
    assert.equal(normalizeApplicationVersion(raw), expected);
  }
});

const database = process.env.PEERLINK_W2_PG_URL;
const grafana = process.env.PEERLINK_W2_GRAFANA_URL;
test('Grafana provisions and executes every version panel on a synthetic fixture', {
  skip: !database || !grafana,
}, async (t) => {
  for (const address of [database, grafana]) {
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(address).hostname));
  }
  const pool = new pg.Pool({ connectionString: database });
  t.after(() => pool.end());
  await pool.query(SCHEMA_SQL);
  const { rows: [existing] } = await pool.query(`
    select count(*)::int as real_devices from push_devices where user_id <> 'w2-grafana-fixture'
  `);
  assert.equal(existing.real_devices, 0, 'Grafana fixture requires a disposable database');
  await pool.query(`
    insert into push_version_production_targets values ('ios','4.0.15+1'), ('android','4.0.15+2')
      on conflict (platform) do update set release = excluded.release;
    insert into push_devices (user_id, device_id, message_token, platform, app_version, last_seen_at) values
      ('w2-grafana-fixture','ios','fixture-1','ios','4.0.15+1',now()),
      ('w2-grafana-fixture','android','fixture-2','android','4.0.15+2',now()),
      ('w2-grafana-fixture','unknown','fixture-3','ios','',now()),
      ('w2-grafana-fixture','test','fixture-4','ios','4.1.0+2026120601',now()),
      ('w2-grafana-fixture','older','fixture-5','android','4.0.14+9',now() - interval '10 days'),
      ('w2-grafana-fixture','desktop','fixture-6','windows','',now())
    on conflict (user_id, device_id) do update set last_seen_at = excluded.last_seen_at;
  `);
  await collectApplicationVersionSnapshot(pool);
  const auth = Buffer.from('admin:' + process.env.PEERLINK_W2_GRAFANA_PASSWORD).toString('base64');
  const headers = { authorization: `Basic ${auth}`, 'content-type': 'application/json' };
  const provisioned = await fetch(grafana + '/api/dashboards/uid/peerlink-overview', { headers });
  assert.equal(provisioned.status, 200);
  const { dashboard: loaded, meta } = await provisioned.json();
  assert.equal(meta.provisioned, true);
  assert.deepEqual(loaded.panels.map((panel) => panel.id), dashboard.panels.map((panel) => panel.id));

  async function frame(id, days, platform) {
    const target = dashboard.panels.find((panel) => panel.id === id).targets[0];
    const now = Date.now();
    const response = await fetch(grafana + '/api/ds/query', {
      method: 'POST', headers,
      body: JSON.stringify({
        from: String(now - 30 * 86400000), to: String(now),
        queries: [{ ...target, rawSql: sqlFor(id, days, platform, true), intervalMs: 3600000, maxDataPoints: 720 }],
      }),
    });
    const json = await response.json();
    assert.equal(response.status, 200, JSON.stringify(json));
    const result = json.results.A;
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.frames[0];
  }
  const legacySql = dashboard.panels.filter((panel) =>
    panel.id < 24 && panel.targets?.[0]?.datasource.type === 'postgres');
  for (const { id } of legacySql) await frame(id, 30, 'all');
  for (const { id, title } of dashboardQueries) {
    const data = await frame(id, 30, 'all');
    assert.ok(data.data.values.some((series) => series.length > 0), title);
    assert.doesNotMatch(JSON.stringify(data.data), /w2-grafana-fixture|fixture-[1-6]/);
    t.diagnostic(`Grafana ${id} ${title}: ${data.schema.fields.length} fields, ${data.data.values[0].length} rows`);
  }
  for (const [days, platform, expectedActive, metrics] of [
    [30, 'all', 6, [40, 100 / 3, 500 / 6, 400 / 6]],
    [7, 'all', 5, [50, 40, 80, 60]],
    [30, 'ios', 3, [100 / 3, 100 / 3, 100, 200 / 3]],
    [30, 'android', 2, [50, 50, 100, 100]],
    [30, 'windows', 1, [null, 0, 0, 0]],
    [30, 'linux', 0, [null, null, null, null]],
  ]) {
    const { schema, data } = await frame(25, days, platform);
    const fields = Object.fromEntries(schema.fields.map(({ name }, i) => [name, data.values[i][0]]));
    assert.equal(fields['Active registered devices'], expectedActive);
    assertMetrics(fields, metrics);
    const history = await frame(29, days, platform);
    assertMetrics(Object.fromEntries(history.schema.fields.map(({ name }, i) =>
      [name, history.data.values[i].at(-1)])), metrics);
    t.diagnostic(`Grafana filter ${days}d/${platform}: ${expectedActive} registered, adoption ${metrics[0] ?? 'N/A'}`);
  }
});

test('Application Versions is provisioned in the existing dashboard and datasource', () => {
  assert.equal(dashboard.uid, 'peerlink-overview');
  assert.equal(dashboard.panels.length, new Set(dashboard.panels.map((panel) => panel.id)).size);
  assert.equal(dashboard.panels.find((panel) => panel.id === 24).title, 'Application Versions');
  assert.equal(dashboardQueries.length, 9);
  assert.equal(dashboard.templating.list[0].current.value, '30');
  for (const panel of dashboardQueries) {
    assert.equal(panel.datasource.uid, 'peerlink-observability-db');
    assert.ok(panel.targets[0].rawQuery);
    assert.doesNotMatch(panel.targets[0].rawSql, /user_id|device_id|token/i);
  }
});

test('PostgreSQL registration, dashboard SQL, retention and snapshots', { skip: !database }, async (t) => {
  const uri = new URL(database);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname));
  const root = new pg.Pool({ connectionString: database });
  const schema = `w2_${randomUUID().replaceAll('-', '')}`;
  await root.query(`create schema ${schema}`);
  uri.searchParams.set('options', `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: uri.toString() });
  t.after(async () => {
    await pool.end();
    await root.query(`drop schema ${schema} cascade`);
    await root.end();
  });
  await pool.query(SCHEMA_SQL);
  const obs = new PushObservability({});
  obs.pool = pool;
  obs.dbReady = true;
  const registry = createDeviceRegistry({ maxDevicesPerUser: 20, observability: obs });
  const fixture = {
    userId: 'private-test-user', deviceId: 'private-test-device',
    token: 'private-test-apns', voipToken: 'private-test-voip',
    platform: 'ios', messageProvider: 'apns', appVersion: '4.0.15+1',
  };
  await registry.registerDevice(fixture);
  const production = { ...fixture, appVersion: '4.0.15+2' };
  await registry.registerDevice(production);
  await registry.registerDevice(production);
  assert.equal((await registry.registerDevice({ ...fixture, appVersion: '' })).appVersion, '4.0.15+2');
  assert.equal((await registry.registerDevice(fixture)).appVersion, '4.0.15+1');
  assert.equal((await registry.registerDevice({ ...fixture, appVersion: 'invalid' })).appVersion, '4.0.15+1');
  assert.equal((await registry.registerDevice({ ...fixture, appVersion: undefined })).appVersion, '4.0.15+1');
  const restarted = createDeviceRegistry({ maxDevicesPerUser: 20, observability: obs });
  await restarted.loadFromStorage();
  assert.equal(restarted.getDevice(fixture).appVersion, '4.0.15+1');
  await restarted.registerDevice(production);
  const { rows: [device] } = await pool.query(
    'select count(*)::int as rows, max(message_provider) as provider, max(voip_token) as voip from push_devices',
  );
  assert.deepEqual(device, { rows: 1, provider: 'apns', voip: fixture.voipToken });

  const initial = (await pool.query(sqlFor(25, 30, 'linux'))).rows[0];
  assert.equal(initial['Active registered devices'], '0');
  assertMetrics(initial, [null, null, null, null]);
  assertMetrics((await pool.query(sqlFor(25))).rows[0], [null, 0, 0, 100]);
  await pool.query(`
    insert into push_version_production_targets values ('ios','4.0.15+2'), ('android','4.0.15+5');
    insert into push_devices (user_id, device_id, message_token, platform, app_version, enabled, last_seen_at) values
      ('private-android','device-a','msg-a','android','4.0.15+5',true,now()),
      ('private-android','device-b','msg-b','android','4.0.15+5',true,now()),
      ('private-a','blank','msg-c','ios','',true,now()),
      ('private-b','older','msg-d','android','4.0.9+900',true,now()-interval '10 days'),
      ('private-c','newer','msg-e','ios','4.0.15+12',true,now()),
      ('private-d','legacy','msg-f','ios','4.0.15',true,now()),
      ('private-e','desktop','msg-g','linux','4.0.15+2',true,now()),
      ('private-f','invalid','msg-h','invalid-platform','private-string',true,now()),
      ('private-g','stale','msg-i','ios','4.0.15+2',true,now()-interval '31 days'),
      ('private-h','disabled','msg-j','ios','4.0.15+2',false,now()),
      ('private-i','voip-only',null,'ios','4.0.15+2',true,now());
    insert into push_version_snapshots values
      (now()-interval '181 days',30,now()-interval '181 days','[]','[]');
  `);
  const result = (await pool.query(sqlFor(25))).rows[0];
  assert.equal(Number(result['Active registered devices']), 9);
  assert.equal(Number(result['Devices with known version']), 7);
  assert.equal(Number(result['Unknown version']), 2);
  assert.equal(Number(result['Devices on older versions']), 1);
  assert.equal(Number(result['Devices on newer/test versions']), 1);
  assertMetrics(result, [300 / 7, 100 / 3, 700 / 9, 700 / 9]);
  assert.equal(Number((await pool.query(sqlFor(25, 7))).rows[0]['Active registered devices']), 8);
  assertMetrics((await pool.query(sqlFor(25, 30, 'ios'))).rows[0], [25, 25, 100, 75]);
  const platformVersions = (await pool.query(sqlFor(28))).rows;
  const android = platformVersions.find((row) => row.Platform === 'android' && row.Build === '5');
  assert.equal(Number(android['Active registered devices']), 2);
  assert.equal(Number(android['Unique registered users']), 1);
  assert.ok(android['Last registration'] instanceof Date);
  assert.doesNotMatch(JSON.stringify(platformVersions), /private-|msg-/);

  const capture = await Promise.all([
    collectApplicationVersionSnapshot(pool), collectApplicationVersionSnapshot(pool),
  ]);
  assert.equal(capture.filter((state) => state === 'captured').length, 1);
  assert.equal(await collectApplicationVersionSnapshot(pool), 'current');
  const { rows: snapshots } = await pool.query('select * from push_version_snapshots order by activity_days');
  assert.deepEqual(snapshots.map((row) => row.activity_days), [7, 30]);
  assert.doesNotMatch(JSON.stringify(snapshots), /private-|msg-/);
  assert.equal(snapshots[1].platform_summary.find((row) => row.platform === 'ios').target, '4.0.15+2');
  await pool.query("update push_version_production_targets set release='4.0.15+12' where platform='ios'");
  assert.ok((await pool.query(sqlFor(31))).rows.some((row) => row.metric === 'ios · 4.0.15+2'));
  assert.ok((await pool.query(sqlFor(33))).rows.some((row) => row['Production release'] === '4.0.15+12'));
  assertMetrics((await pool.query(sqlFor(29))).rows[0], [300 / 7, 100 / 3, 700 / 9, 700 / 9]);
  for (const { id } of dashboardQueries) await pool.query(sqlFor(id));

  await pool.query(`
    insert into push_devices (user_id, device_id, message_token, platform, app_version)
    select 'bulk-' || i, 'bulk-' || i, 'bulk-' || i, 'android', '4.1.1+' || i
    from generate_series(1,10000) i;
    analyze push_devices;
  `);
  const { rows: plan } = await pool.query('explain (analyze, buffers, format json) ' + sqlFor(25));
  t.diagnostic(`10,009 active fixture registrations, summary Execution Time ${plan[0]['QUERY PLAN'][0]['Execution Time']} ms`);
  await pool.query('delete from push_version_snapshots');
  await collectApplicationVersionSnapshot(pool);
  const { rows: [bounded] } = await pool.query(`
    select version_distribution from push_version_snapshots where activity_days = 30
  `);
  const androidRows = bounded.version_distribution.filter((row) => row.platform === 'android');
  assert.equal(androidRows.length, 33);
  assert.ok(androidRows.some((row) => row.version === 'Other versions'));
  assert.equal(androidRows.reduce((total, row) => total + row.active, 0), 10003);

  await pool.query(`
    truncate push_devices, push_version_snapshots, push_version_production_targets;
    insert into push_devices (user_id, device_id, message_token, platform, app_version)
    select 'matrix', 'device-' || i, 'token-' || i,
      case when i <= 100 then 'ios' else 'android' end,
      case when i <= 100 then '4.1.0+1' else '4.1.0+2' end
    from generate_series(1,200) i;
    insert into push_version_production_targets values ('ios','4.1.0+1'), ('android','4.1.0+2');
  `);
  const current = async (days = 30, platform = 'all') =>
    (await pool.query(sqlFor(25, days, platform))).rows[0];
  assertMetrics(await current(), [100, 100, 100, 100]);
  await pool.query(`
    insert into push_devices (user_id, device_id, message_token, platform, app_version)
    select 'matrix', 'device-' || i, 'token-' || i, 'windows', '4.1.0+1'
      from generate_series(201,250) i;
  `);
  assertMetrics(await current(), [100, 80, 80, 100]);
  await collectApplicationVersionSnapshot(pool);
  await pool.query(`
    update push_version_snapshots set bucket_at = bucket_at - interval '1 hour',
      measured_at = measured_at - interval '1 hour';
    update push_devices set platform = case device_id when 'device-201' then 'macos'
      when 'device-202' then 'linux' else platform end;
    update push_devices set app_version = '' where device_id in ('device-1','device-203');
    delete from push_version_production_targets where platform = 'android';
  `);
  assertMetrics(await current(), [99, 39.6, 40, 99.2]);
  assertMetrics(await current(7, 'ios'), [99, 99, 100, 99]);
  assertMetrics(await current(30, 'android'), [null, 0, 0, 100]);
  assert.equal(Number((await current())['Devices on older versions']), 0);
  assert.equal(Number((await current())['Unknown version']), 2);
  await pool.query(`
    delete from push_version_production_targets;
    insert into push_version_production_targets values ('android','4.1.0+3');
  `);
  assertMetrics(await current(), [0, 0, 40, 99.2]);
  assertMetrics(await current(30, 'android'), [0, 0, 100, 100]);
  await collectApplicationVersionSnapshot(pool);
  await pool.query('delete from push_version_production_targets');
  assertMetrics(await current(), [null, 0, 0, 99.2]);
  assertMetrics(await current(7, 'other'), [null, null, null, null]);
  for (const days of [7, 30]) {
    const history = async (platform) => (await pool.query(sqlFor(29, days, platform))).rows;
    const [before, after] = await history('all');
    assertMetrics(before, [100, 80, 80, 100]);
    assertMetrics(after, [0, 0, 40, 99.2]);
    assertMetrics((await history('ios'))[1], [null, 0, 0, 99]);
    assertMetrics((await history('android'))[1], [0, 0, 100, 100]);
    assertMetrics((await history('linux'))[0], [null, null, null, null]);
  }
});
