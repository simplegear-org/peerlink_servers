// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { protocolEvent } from './observability/protocol-events.js';
import {
  canonicalRosterRow, durableRosterFile, readRosterSnapshot, RosterStorageError, syncFile, validateRosterRow,
} from './relay-roster-snapshot.js';

const SCHEMA_VERSION = 1;
export const ROSTER_SWEEP_LIMIT = 64;
const ROLLBACK_FORMAT = 'peerlink-relay-roster-json-v1\n';
const ROLLBACK_ENTRIES = ['messages.json', 'ack-tombstones.json', 'blobs.json', 'blob-uploads.json', 'blob-upload-chunks'];
const SCHEMA = [
  `CREATE TABLE roster_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    migration_id TEXT NOT NULL, source_digest TEXT, source_count INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    changed INTEGER NOT NULL CHECK (changed IN (0, 1))
  ) STRICT`,
  `CREATE TABLE roster_groups (
    group_id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL,
    updated_at INTEGER, expired_at INTEGER, replay_due_at INTEGER,
    CHECK ((updated_at IS NULL) != (expired_at IS NULL))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX roster_updated ON roster_groups (updated_at) WHERE updated_at IS NOT NULL',
  'CREATE INDEX roster_expired ON roster_groups (expired_at) WHERE expired_at IS NOT NULL AND replay_due_at IS NULL',
  'CREATE INDEX roster_replay_due ON roster_groups (replay_due_at) WHERE replay_due_at IS NOT NULL',
];

function openPrivate(filename, existing = false) {
  const fd = fs.openSync(filename, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW |
    (existing ? 0 : fs.constants.O_CREAT), 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new RosterStorageError('roster_not_regular_file');
    return new Database(filename, { fileMustExist: true, timeout: 1000 });
  } finally {
    fs.closeSync(fd);
  }
}

function rosterPaths(directory) {
  return {
    directory,
    lock: path.join(directory, 'group-memberships.lock.sqlite'),
    source: path.join(directory, 'group-memberships.json'),
    database: path.join(directory, 'group-memberships.sqlite'),
    staging: path.join(directory, 'group-memberships.staging.sqlite'),
    marker: path.join(directory, 'group-memberships.migration.json'),
    seal: path.join(directory, 'group-memberships.activated'),
    rollback: path.join(directory, 'group-memberships.rollback'),
  };
}

function acquireOwnership(files) {
  fs.mkdirSync(files.directory, { recursive: true, mode: 0o700 });
  const lock = openPrivate(files.lock);
  try {
    lock.pragma('busy_timeout = 0');
    // Materialize the lock database before beginning a lasting transaction.
    // An empty SQLite file does not enforce the same locking protocol.
    lock.exec('CREATE TABLE IF NOT EXISTS roster_writer_lock (singleton INTEGER PRIMARY KEY)');
    // A rollback-journal EXCLUSIVE lock is released by the OS on SIGKILL.
    // This connection owns the whole directory for the lifetime of the writer.
    lock.exec('BEGIN EXCLUSIVE');
    lock.exec('INSERT OR IGNORE INTO roster_writer_lock VALUES (1)');
    if (lock.pragma('journal_mode', { simple: true }) !== 'delete') {
      throw new RosterStorageError('roster_lock_mode_mismatch');
    }
    return lock;
  } catch (error) {
    lock.close();
    throw new RosterStorageError(error.code === 'SQLITE_BUSY' ? 'roster_writer_busy' : 'roster_lock_unavailable', error);
  }
}

function snapshotIfPresent(source, visit) {
  if (!fs.existsSync(source)) {
    // lstat also distinguishes a dangling symlink from a clean volume.
    if (fs.lstatSync(source, { throwIfNoEntry: false })) throw new RosterStorageError('roster_source_unreadable');
    return { digest: null, count: 0 };
  }
  if (!fs.lstatSync(source).isFile()) throw new RosterStorageError('roster_source_unreadable');
  return readRosterSnapshot(source, visit);
}

function compareSource(db, source, expected) {
  const lookup = db.prepare('SELECT payload FROM roster_groups WHERE group_id = ?');
  const actual = snapshotIfPresent(source, (groupId, row) => {
    if (lookup.get(groupId)?.payload !== canonicalRosterRow(row)) {
      throw new RosterStorageError('roster_import_semantic_mismatch');
    }
  });
  if (actual.digest !== expected.source_digest || actual.count !== expected.source_count ||
      db.prepare('SELECT count(*) AS count FROM roster_groups').get().count !== actual.count) {
    throw new RosterStorageError('roster_import_digest_mismatch');
  }
}

function rowParameters(groupId, row) {
  const expiredAt = row.expiredAtMs ?? null;
  let replayDue = null;
  for (const { expiresAtMs } of row.recentRosterWrites ?? []) {
    replayDue = replayDue === null ? expiresAtMs : Math.min(replayDue, expiresAtMs);
  }
  // An expired membership is due for deletion once both its fence and all
  // replay entries have expired. Keep it out of the expired index meanwhile.
  return [groupId, canonicalRosterRow(row), expiredAt === null ? row.updatedAtMs : null, expiredAt, replayDue];
}

function validateDatabase(db, full = false) {
  const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name LIKE 'roster_%'").pluck().all();
  if (db.pragma('user_version', { simple: true }) !== SCHEMA_VERSION ||
      schema.length !== SCHEMA.length || !SCHEMA.every((sql) => schema.includes(sql))) {
    throw new RosterStorageError('roster_schema_mismatch');
  }
  if (db.pragma(full ? 'integrity_check' : 'quick_check', { simple: true }) !== 'ok') {
    throw new RosterStorageError('roster_integrity_failed');
  }
  const meta = db.prepare('SELECT * FROM roster_meta WHERE singleton = 1').get();
  if (!meta || !/^[a-f0-9-]{36}$/.test(meta.migration_id) || meta.source_count < 0 ||
      (meta.source_digest === null ? meta.source_count !== 0 : !/^[a-f0-9]{64}$/.test(meta.source_digest))) {
    throw new RosterStorageError('roster_marker_invalid');
  }
  return meta;
}

// SQLite can discard a damaged WAL suffix and open the older checkpointed DB.
// Check the WAL before SQLite recovery can hide damage to admitted fences.
// A short final frame or an old-generation suffix is handled by SQLite.
// Format: https://sqlite.org/fileformat2.html#walformat
function checkWal(database) {
  const filename = database + '-wal';
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat || (stat.isFile() && stat.size === 0)) return;
  const requireWal = (condition) => {
    if (!condition) throw new RosterStorageError('roster_wal_integrity_failed');
  };
  requireWal(stat.isFile() && stat.size >= 32);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(32);
    requireWal(fs.readSync(fd, header, 0, header.length, 0) === header.length);
    const magic = header.readUInt32BE(0);
    const pageSize = header.readUInt32BE(8);
    requireWal((magic === 0x377f0682 || magic === 0x377f0683) && header.readUInt32BE(4) === 3007000 &&
      pageSize >= 512 && pageSize <= 65_536 && (pageSize & (pageSize - 1)) === 0);
    const readWord = magic === 0x377f0682 ? Buffer.prototype.readUInt32LE : Buffer.prototype.readUInt32BE;
    let first = 0;
    let second = 0;
    const checksum = (buffer, start, end) => {
      for (let offset = start; offset < end; offset += 8) {
        first = (first + readWord.call(buffer, offset) + second) >>> 0;
        second = (second + readWord.call(buffer, offset + 4) + first) >>> 0;
      }
    };
    checksum(header, 0, 24);
    requireWal(first === header.readUInt32BE(24) && second === header.readUInt32BE(28));
    const frame = Buffer.alloc(pageSize + 24);
    for (let offset = header.length; offset + frame.length <= stat.size; offset += frame.length) {
      requireWal(fs.readSync(fd, frame, 0, frame.length, offset) === frame.length);
      if (!frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
      checksum(frame, 0, 8);
      checksum(frame, 24, frame.length);
      requireWal(first === frame.readUInt32BE(16) && second === frame.readUInt32BE(20));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function markerFor(meta) {
  return {
    schemaVersion: SCHEMA_VERSION, migrationId: meta.migration_id,
    sourceDigest: meta.source_digest, sourceCount: meta.source_count,
  };
}

function importSnapshot(files, checkpoint) {
  const source = snapshotIfPresent(files.source, () => {});
  checkpoint('source_validated');
  for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(files.staging + suffix, { force: true });
  const staged = openPrivate(files.staging);
  try {
    staged.pragma('journal_mode = DELETE');
    staged.pragma('synchronous = FULL');
    staged.transaction(() => {
      staged.exec(SCHEMA.join(';'));
      staged.pragma(`user_version = ${SCHEMA_VERSION}`);
      const insert = staged.prepare('INSERT INTO roster_groups VALUES (?, ?, ?, ?, ?)');
      const imported = snapshotIfPresent(files.source, (groupId, row) => {
        try {
          insert.run(...rowParameters(groupId, row));
        } catch (error) {
          if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') throw new RosterStorageError('roster_duplicate_group', error);
          throw error;
        }
        checkpoint('import_row');
      });
      if (imported.digest !== source.digest || imported.count !== source.count) {
        throw new RosterStorageError('roster_source_changed');
      }
      staged.prepare('INSERT INTO roster_meta VALUES (1, ?, ?, ?, 0, 0)')
        .run(randomUUID(), source.digest, source.count);
      checkpoint('before_import_commit');
    })();
    checkpoint('import_committed');
    compareSource(staged, files.source, validateDatabase(staged, true));
    checkpoint('import_verified');
  } finally {
    staged.close();
  }
  syncFile(files.staging);
  checkpoint('staging_synced');
  fs.renameSync(files.staging, files.database);
  syncFile(files.directory);
  checkpoint('database_published');
}

function activateDatabase(files, checkpoint) {
  const marker = fs.lstatSync(files.marker, { throwIfNoEntry: false });
  const seal = fs.lstatSync(files.seal, { throwIfNoEntry: false });
  if (seal && !marker) throw new RosterStorageError('roster_marker_missing');
  if (!fs.lstatSync(files.database, { throwIfNoEntry: false })) {
    if (marker || ['-wal', '-shm', '-journal'].some((suffix) => fs.existsSync(files.database + suffix))) {
      throw new RosterStorageError('roster_database_missing');
    }
    importSnapshot(files, checkpoint);
  }
  checkWal(files.database);
  const db = openPrivate(files.database, true);
  try {
    const meta = validateDatabase(db);
    const expected = canonicalRosterRow(markerFor(meta));
    if (marker) {
      if (!marker.isFile() || canonicalRosterRow(JSON.parse(fs.readFileSync(files.marker, 'utf8'))) !== expected) {
        throw new RosterStorageError('roster_marker_mismatch');
      }
    } else {
      if (meta.active || meta.changed) throw new RosterStorageError('roster_marker_missing');
      compareSource(db, files.source, meta);
      durableRosterFile(files.marker, (fd) => {
        checkpoint('marker_opened');
        fs.writeFileSync(fd, expected);
        checkpoint('marker_written');
      });
      checkpoint('marker_committed');
    }
    if (seal) {
      if (!seal.isFile() || fs.readFileSync(files.seal, 'utf8') !== expected) {
        throw new RosterStorageError('roster_marker_mismatch');
      }
    } else {
      // Retain a separate activation record so losing the DB and marker
      // together cannot silently re-import the preserved legacy source.
      if (meta.active || meta.changed) throw new RosterStorageError('roster_activation_missing');
      durableRosterFile(files.seal, (fd) => fs.writeFileSync(fd, expected));
      checkpoint('activation_synced');
    }
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
      throw new RosterStorageError('roster_journal_mode_mismatch');
    }
    db.pragma('synchronous = FULL');
    db.pragma('fullfsync = ON');
    db.pragma('checkpoint_fullfsync = ON');
    db.pragma('wal_autocheckpoint = 256');
    db.pragma('journal_size_limit = 4194304');
    db.pragma('cache_size = -8192');
    if (!meta.active) {
      db.prepare('UPDATE roster_meta SET active = 1 WHERE singleton = 1').run();
      syncFile(files.directory);
      checkpoint('runtime_activated');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function classifyStorage(error) {
  if (error instanceof RosterStorageError) return error.reason;
  if (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL') return 'roster_disk_full';
  if (error.code === 'EROFS' || error.code?.startsWith('SQLITE_READONLY')) return 'roster_read_only';
  if (error.code === 'SQLITE_CORRUPT' || error.code === 'SQLITE_NOTADB') return 'roster_integrity_failed';
  if (error instanceof SyntaxError) return 'roster_marker_invalid';
  return 'roster_io_unavailable';
}

function encodeRoster(groupId, row) {
  const encoded = row.memberPeerIds ? { ...row, memberPeerIds: [...row.memberPeerIds] } : row;
  const normalized = JSON.parse(JSON.stringify(encoded));
  validateRosterRow(groupId, normalized);
  return normalized;
}

function decodeRoster(groupId, payload) {
  const row = JSON.parse(payload);
  validateRosterRow(groupId, row);
  if (row.memberPeerIds) row.memberPeerIds = new Set(row.memberPeerIds);
  return row;
}

export class RelayGroupMembershipStore {
  #db;
  #lock;
  #get;
  #write;
  #remove;
  #due;
  #commit;
  #failure;

  constructor(directory, { checkpoint = () => {} } = {}) {
    const files = rosterPaths(directory);
    const operationId = randomUUID();
    const event = (result, reason) => protocolEvent('relay', 'restore', result, reason, operationId, 'relay_roster_storage');
    event('started', 'roster_opening');
    try {
      this.#lock = acquireOwnership(files);
      checkpoint('ownership_acquired');
      this.#db = activateDatabase(files, checkpoint);
      this.#get = this.#db.prepare('SELECT payload FROM roster_groups WHERE group_id = ?').pluck();
      this.#write = this.#db.prepare(`INSERT INTO roster_groups VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at,
        expired_at=excluded.expired_at, replay_due_at=excluded.replay_due_at`);
      this.#remove = this.#db.prepare('DELETE FROM roster_groups WHERE group_id = ?');
      this.#due = [
        ['updated_at', ''],
        ['expired_at', 'AND replay_due_at IS NULL'],
        ['replay_due_at', ''],
      ].map(([column, filter]) => this.#db.prepare(
        `SELECT group_id FROM roster_groups WHERE ${column} <= ? ${filter} ORDER BY ${column} LIMIT ${ROSTER_SWEEP_LIMIT}`,
      ).pluck());
      const dirty = this.#db.prepare('UPDATE roster_meta SET changed = 1 WHERE singleton = 1 AND changed = 0');
      this.#commit = this.#db.transaction((work) => {
        if (work()) dirty.run();
      });
      event('ok', 'roster_ready');
    } catch (error) {
      this.close();
      const reason = classifyStorage(error);
      event('failed', reason);
      throw new RosterStorageError(reason);
    }
  }

  get ready() { return Boolean(this.#db?.open && !this.#failure); }

  #run(work) {
    if (this.#failure) throw this.#failure;
    try {
      return work();
    } catch (error) {
      this.#failure = new RosterStorageError(classifyStorage(error));
      throw this.#failure;
    }
  }

  #save(groupId, row) {
    this.#write.run(...rowParameters(groupId, encodeRoster(groupId, row)));
    return true;
  }

  get(groupId) {
    return this.#run(() => {
      const payload = this.#get.get(groupId);
      return payload === undefined ? undefined : decodeRoster(groupId, payload);
    });
  }

  set(groupId, row) {
    this.#run(() => this.#commit(() => this.#save(groupId, row)));
  }

  delete(groupId) {
    this.#run(() => this.#commit(() => this.#remove.run(groupId).changes > 0));
  }

  sweep(now, membershipCutoff, fenceCutoff, prune) {
    return this.#run(() => {
      const candidates = this.#due.map((query, index) => query.all([membershipCutoff, fenceCutoff, now][index]));
      const groupIds = new Set();
      const rounds = Math.max(...candidates.map((queue) => queue.length));
      for (let index = 0; index < rounds && groupIds.size < ROSTER_SWEEP_LIMIT; index += 1) {
        for (const queue of candidates) {
          if (index < queue.length) groupIds.add(queue[index]);
          if (groupIds.size === ROSTER_SWEEP_LIMIT) break;
        }
      }
      if (!groupIds.size) return 0;
      this.#commit(() => {
        for (const groupId of groupIds) {
          const current = decodeRoster(groupId, this.#get.get(groupId));
          const next = prune(current, now);
          if (next === null) this.#remove.run(groupId);
          else this.#save(groupId, next);
        }
        return true;
      });
      return groupIds.size;
    });
  }

  checkpoint() {
    return this.#run(() => this.#db.pragma('wal_checkpoint(PASSIVE)')[0]);
  }

  close() {
    try {
      this.#db?.close();
    } finally {
      this.#lock?.close();
    }
  }
}

function writeSnapshot(fd, entries) {
  fs.writeFileSync(fd, '[');
  let count = 0;
  for (const [groupId, payload] of entries) {
    fs.writeFileSync(fd, `${count ? ',' : ''}[${JSON.stringify(groupId)},${payload}]`);
    count += 1;
  }
  fs.writeFileSync(fd, ']');
  return count;
}

// Emergency snapshot writer. Use the same row codec and OS-released lock as
// SQLite, with a durable whole-map replacement as in the historical store.
export class RelayRollbackMembershipStore {
  #rows = new Map();
  #files;
  #lock;
  #failure;
  #checkpoint;

  constructor(directory, { checkpoint = () => {} } = {}) {
    this.#files = rosterPaths(directory);
    this.#checkpoint = checkpoint;
    const operationId = randomUUID();
    const event = (result, reason) => protocolEvent('relay', 'restore', result, reason, operationId, 'relay_roster_storage');
    event('started', 'roster_rollback_opening');
    try {
      const { source, database, marker, seal, staging, rollback } = this.#files;
      this.#lock = acquireOwnership(this.#files);
      if ([marker, seal, ...[database, staging].flatMap((file) =>
        ['', '-wal', '-shm', '-journal'].map((suffix) => file + suffix))]
        .some((file) => fs.lstatSync(file, { throwIfNoEntry: false }))) {
        throw new RosterStorageError('roster_rollback_sqlite_present');
      }
      if (![rollback, source].every((file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) ||
          fs.readFileSync(rollback, 'utf8') !== ROLLBACK_FORMAT) {
        throw new RosterStorageError('roster_rollback_volume_required');
      }
      readRosterSnapshot(source, (groupId, row) => {
        if (this.#rows.has(groupId)) throw new RosterStorageError('roster_duplicate_group');
        this.#rows.set(groupId, canonicalRosterRow(row));
      });
      event('ok', 'roster_rollback_ready');
    } catch (error) {
      this.close();
      const reason = classifyStorage(error);
      event('failed', reason);
      throw new RosterStorageError(reason);
    }
  }

  get ready() { return Boolean(this.#lock?.open && !this.#failure); }

  #requireReady() {
    if (!this.ready) throw this.#failure ?? new RosterStorageError('roster_io_unavailable');
  }

  #write(apply) {
    this.#requireReady();
    try {
      const next = new Map(this.#rows);
      if (!apply(next)) return;
      durableRosterFile(this.#files.source, (fd) => {
        writeSnapshot(fd, next);
        this.#checkpoint('rollback_snapshot_written');
      });
      this.#checkpoint('rollback_snapshot_committed');
      this.#rows = next;
    } catch (error) {
      this.#failure = new RosterStorageError(classifyStorage(error));
      throw this.#failure;
    }
  }

  get(groupId) {
    this.#requireReady();
    const payload = this.#rows.get(groupId);
    return payload === undefined ? undefined : decodeRoster(groupId, payload);
  }

  set(groupId, row) {
    this.#write((next) => next.set(groupId, canonicalRosterRow(encodeRoster(groupId, row))));
  }

  delete(groupId) {
    this.#write((next) => next.delete(groupId));
  }

  sweep(now, membershipCutoff, fenceCutoff, prune) {
    this.#requireReady();
    const changes = new Map();
    for (const [groupId, payload] of this.#rows) {
      const row = decodeRoster(groupId, payload);
      const membershipDue = row.expiredAtMs === undefined
        ? row.updatedAtMs <= membershipCutoff : row.expiredAtMs <= fenceCutoff;
      if (!membershipDue && !row.recentRosterWrites?.some(({ expiresAtMs }) => expiresAtMs <= now)) continue;
      const next = prune(row, now);
      if (next !== row) changes.set(groupId, next === null ? null : canonicalRosterRow(encodeRoster(groupId, next)));
      if (changes.size === ROSTER_SWEEP_LIMIT) break;
    }
    if (changes.size) this.#write((next) => {
      for (const [groupId, row] of changes) {
        if (row === null) next.delete(groupId);
        else next.set(groupId, row);
      }
      return true;
    });
    return changes.size;
  }

  // Whole-file commits already sync both the snapshot and directory.
  checkpoint() {}

  close() {
    this.#lock?.close();
  }
}

// The published 1.7.21 implementation loses pins, replay and pinned expiry
// state. Permit this target only when the exact snapshot has no such fences.
function allowsPublishedRollback(row) {
  if (row.ownerSigningKey || row.ownerGrantScope || row.ownerDelegationVersion !== undefined ||
      row.lastRosterWrite || row.recentRosterWrites !== undefined) return false;
  return row.expiredAtMs === undefined || Object.keys(row).length === 1;
}

function copyRollbackEntry(source, destination) {
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { mode: 0o700 });
    for (const name of fs.readdirSync(source)) copyRollbackEntry(path.join(source, name), path.join(destination, name));
  } else if (stat.isFile()) {
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  } else {
    throw new RosterStorageError('roster_rollback_invalid_entry');
  }
  const owner = fs.statSync(destination);
  if (owner.uid !== stat.uid || owner.gid !== stat.gid) fs.chownSync(destination, stat.uid, stat.gid);
  fs.chmodSync(destination, stat.mode & 0o777);
  syncFile(destination);
}

export function exportRelayRoster(directory, outputDirectory, {
  requirePublishedCompatibility = false, rollbackVolume = false, checkpoint = () => {},
} = {}) {
  const files = rosterPaths(directory);
  const destination = rollbackVolume ? path.join(outputDirectory, 'relay') : outputDirectory;
  let staged;
  const operationId = randomUUID();
  const event = (result, reason) => protocolEvent('relay', 'export', result, reason, operationId, 'relay_roster_storage');
  let lock;
  let db;
  event('started', 'roster_export_opening');
  try {
    if (!fs.lstatSync(files.marker).isFile() || !fs.lstatSync(files.seal).isFile() ||
        !fs.lstatSync(files.database).isFile()) {
      throw new RosterStorageError('roster_export_source_missing');
    }
    const sourcePath = fs.realpathSync(directory);
    const outputPath = fs.realpathSync(outputDirectory);
    if (sourcePath === outputPath || (rollbackVolume && outputPath.startsWith(sourcePath + path.sep)) ||
        fs.lstatSync(rollbackVolume ? destination : rosterPaths(destination).source, { throwIfNoEntry: false })) {
      throw new RosterStorageError('roster_export_destination_exists');
    }
    lock = acquireOwnership(files);
    checkWal(files.database);
    db = new Database(files.database, { readonly: true, fileMustExist: true, timeout: 1000 });
    const meta = validateDatabase(db, true);
    const expectedMarker = canonicalRosterRow(markerFor(meta));
    if (!meta.active || canonicalRosterRow(JSON.parse(fs.readFileSync(files.marker, 'utf8'))) !== expectedMarker ||
        fs.readFileSync(files.seal, 'utf8') !== expectedMarker) throw new RosterStorageError('roster_marker_mismatch');
    if (rollbackVolume) staged = fs.mkdtempSync(path.join(outputDirectory, '.relay-export-'));
    const target = rosterPaths(staged ?? destination);
    let compatible = true;
    let verified;
    durableRosterFile(target.source, (fd, temporary) => {
      const count = writeSnapshot(fd, (function* () {
        for (const { group_id: groupId, payload } of db.prepare('SELECT group_id, payload FROM roster_groups ORDER BY group_id').iterate()) {
          const row = JSON.parse(payload);
          validateRosterRow(groupId, row);
          compatible = compatible && allowsPublishedRollback(row);
          yield [groupId, payload];
        }
      })());
      checkpoint('export_snapshot_written');
      if (requirePublishedCompatibility && !compatible) {
        throw new RosterStorageError('roster_legacy_downgrade_blocked');
      }
      const expected = db.prepare('SELECT payload FROM roster_groups WHERE group_id = ?').pluck();
      verified = readRosterSnapshot(temporary, (groupId, row) => {
        if (expected.get(groupId) !== canonicalRosterRow(row)) {
          throw new RosterStorageError('roster_export_semantic_mismatch');
        }
      });
      if (verified.count !== count) throw new RosterStorageError('roster_export_count_mismatch');
    });
    if (rollbackVolume) {
      for (const name of ROLLBACK_ENTRIES) copyRollbackEntry(path.join(directory, name), path.join(staged, name));
      durableRosterFile(target.rollback, (fd) => fs.writeFileSync(fd, ROLLBACK_FORMAT));
      const { uid, gid, mode } = fs.statSync(directory);
      for (const name of [target.source, target.rollback, staged]) {
        const owner = fs.statSync(name);
        if (owner.uid !== uid || owner.gid !== gid) fs.chownSync(name, uid, gid);
        syncFile(name);
      }
      fs.chmodSync(staged, mode & 0o777);
      syncFile(staged);
      checkpoint('rollback_volume_staged');
      fs.renameSync(staged, destination);
      staged = undefined;
      syncFile(outputDirectory);
    }
    event('ok', rollbackVolume ? 'roster_rollback_volume_ready' :
      compatible ? 'roster_export_verified' : 'roster_export_verified_downgrade_blocked');
    return { ...verified, changed: Boolean(meta.changed), compatibleWithPublished121: compatible };
  } catch (error) {
    const reason = classifyStorage(error);
    event('failed', reason);
    throw new RosterStorageError(reason);
  } finally {
    try {
      try {
        if (staged) fs.rmSync(staged, { force: true, recursive: true });
      } finally {
        db?.close();
      }
    } finally {
      lock?.close();
    }
  }
}
