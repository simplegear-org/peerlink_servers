// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function fsyncDirectory(directory) {
  let descriptor;
  try {
    descriptor = fs.openSync(directory, 'r');
    fs.fsyncSync(descriptor);
  } catch (error) {
    // Some development filesystems do not support directory fsync. Linux
    // production filesystems do; the preceding file fsync still protects the
    // snapshot contents when directory fsync is unavailable.
    if (!['EINVAL', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
  } finally {
    if (descriptor != null) fs.closeSync(descriptor);
  }
}

class PersistentRelayMap extends Map {
  constructor(filePath, { encodeValue = (value) => value, decodeValue = (value) => value, strict = false } = {}) {
    super();
    this.filePath = filePath;
    this.encodeValue = encodeValue;
    this.decodeValue = decodeValue;
    this.strict = strict;
    this.#load();
  }

  set(key, value) {
    const existed = this.has(key);
    const previous = this.get(key);
    super.set(key, value);
    try {
      this.#save();
    } catch (error) {
      if (existed) super.set(key, previous);
      else super.delete(key);
      throw error;
    }
    return this;
  }

  delete(key) {
    const previous = this.get(key);
    const deleted = super.delete(key);
    if (deleted) {
      try {
        this.#save();
      } catch (error) {
        super.set(key, previous);
        throw error;
      }
    }
    return deleted;
  }

  // Publish migrations and bulk GC in a single atomic snapshot.
  rewriteEntries(transform) {
    const updates = [];
    for (const [key, value] of this) {
      const next = transform(key, value);
      if (next !== value) updates.push([key, value, next]);
    }
    if (!updates.length) return;
    for (const [key, , next] of updates) {
      if (next === null) super.delete(key);
      else super.set(key, next);
    }
    try {
      this.#save();
    } catch (error) {
      for (const [key, previous] of updates) super.set(key, previous);
      throw error;
    }
  }

  #load() {
    try {
      this.#discardTemporarySnapshots();
      if (!fs.existsSync(this.filePath)) return;
      const entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(entries)) throw new Error('expected entry array');
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
          if (this.strict) throw new Error('invalid entry');
          continue;
        }
        const value = this.decodeValue(entry[1], entry[0]);
        if (value !== null) super.set(entry[0], value);
        else if (this.strict) throw new Error('invalid entry');
      }
    } catch (error) {
      if (this.strict) throw new Error('retention_snapshot_unreadable');
      console.error(`[relay] could not load ${this.filePath}: ${error.message}`);
    }
  }

  #save() {
    const directory = path.dirname(this.filePath);
    fs.mkdirSync(directory, { recursive: true });
    const entries = [...this.entries()].map(([key, value]) => [key, this.encodeValue(value)]);
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    let descriptor;

    try {
      descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify(entries), 'utf8');
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = null;

      fs.renameSync(temporaryPath, this.filePath);
      fsyncDirectory(directory);
    } catch (error) {
      if (descriptor != null) fs.closeSync(descriptor);
      try {
        fs.unlinkSync(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      }
      throw error;
    }
  }

  #discardTemporarySnapshots() {
    const directory = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.tmp-`;

    if (!fs.existsSync(directory)) return;

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith(prefix)) {
        fs.unlinkSync(path.join(directory, entry.name));
      }
    }
  }
}

export class RelayMessageStore extends PersistentRelayMap {
  constructor(dataDir) {
    super(path.join(dataDir, 'messages.json'), { strict: true });
  }
}

export class RelayBlobStore extends PersistentRelayMap {
  constructor(dataDir) {
    super(path.join(dataDir, 'blobs.json'));
  }
}

export class RelayGroupMembershipStore extends PersistentRelayMap {
  constructor(dataDir) {
    super(path.join(dataDir, 'group-memberships.json'), {
      encodeValue: (value) => (
        Number.isFinite(value.expiredAtMs)
          ? { expiredAtMs: value.expiredAtMs }
          : { ...value, memberPeerIds: [...value.memberPeerIds] }
      ),
      decodeValue: (value) => {
        if (!value || typeof value !== 'object') return null;
        if (Number.isFinite(value.expiredAtMs)) return { expiredAtMs: value.expiredAtMs };
        if (!Array.isArray(value.memberPeerIds)) return null;
        return { ...value, memberPeerIds: new Set(value.memberPeerIds) };
      },
    });
  }
}

export class RelayAckTombstoneStore extends PersistentRelayMap {
  constructor(dataDir) {
    super(path.join(dataDir, 'ack-tombstones.json'), {
      strict: true,
      encodeValue: (value) => value,
      decodeValue: (value, key) => {
        if (Number.isFinite(value)) {
          const separatorIndex = key.indexOf('|');
          return {
            recipient: separatorIndex < 0 ? '' : key.slice(0, separatorIndex),
            messageId: separatorIndex < 0 ? key : key.slice(separatorIndex + 1),
            ackedAtMs: value,
            expiresAtMs: null,
          };
        }
        if (!value || typeof value !== 'object' || !Number.isFinite(value.ackedAtMs)) {
          return null;
        }
        if (value.retentionVersion !== undefined &&
            (value.retentionVersion !== 1 || !Number.isSafeInteger(value.expiresAtMs))) return null;
        return {
          recipient: typeof value.recipient === 'string' ? value.recipient : '',
          messageId: typeof value.messageId === 'string' ? value.messageId : '',
          ackedAtMs: value.ackedAtMs,
          ...(value.retentionVersion === 1 ? { retentionVersion: 1 } : {}),
          expiresAtMs: Number.isFinite(value.expiresAtMs) ? value.expiresAtMs : null,
        };
      },
    });
  }
}

export class RelayBlobUploadStore extends PersistentRelayMap {
  constructor(dataDir) {
    const chunksDirectory = path.join(dataDir, 'blob-upload-chunks');
    const legacyUploadKeys = new Set();
    const chunkPath = (key, index) => path.join(
      chunksDirectory,
      crypto.createHash('sha256').update(key).digest('hex'),
      `${index}.chunk`,
    );
    super(path.join(dataDir, 'blob-uploads.json'), {
      encodeValue: (value) => ({
        ...value,
        // Chunk contents live in individual files.  Keeping only their indexes
        // in the snapshot prevents each incoming chunk from rewriting every
        // previously received megabyte synchronously.
        chunks: [...value.chunks.keys()],
      }),
      decodeValue: (value, key) => {
        if (!value || typeof value !== 'object' || !Array.isArray(value.chunks)) return null;
        const chunks = new Map();
        for (const entry of value.chunks) {
          // Accept pre-1.7.7 snapshots, whose chunks were embedded as base64.
          if (Array.isArray(entry) && Number.isInteger(entry[0]) && typeof entry[1] === 'string') {
            const bytes = Buffer.from(entry[1], 'base64');
            legacyUploadKeys.add(key);
            chunks.set(entry[0], bytes);
            continue;
          }
          if (!Number.isInteger(entry)) continue;
          try {
            chunks.set(entry, fs.readFileSync(chunkPath(key, entry)));
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
        return { ...value, chunks };
      },
    });
    this.chunksDirectory = chunksDirectory;
    for (const key of legacyUploadKeys) {
      const upload = this.get(key);
      if (!upload) continue;
      for (const [index, bytes] of upload.chunks) this.#writeChunk(key, index, bytes);
      this.set(key, upload);
    }
  }

  storeChunk(key, index, bytes) {
    this.#writeChunk(key, index, bytes);
  }

  delete(key) {
    const deleted = super.delete(key);
    if (deleted) fs.rmSync(this.#uploadDirectory(key), { recursive: true, force: true });
    return deleted;
  }

  #uploadDirectory(key) {
    return path.join(this.chunksDirectory, crypto.createHash('sha256').update(key).digest('hex'));
  }

  #chunkPath(key, index) {
    return path.join(this.#uploadDirectory(key), `${index}.chunk`);
  }

  #writeChunk(key, index, bytes) {
    const directory = this.#uploadDirectory(key);
    fs.mkdirSync(directory, { recursive: true });
    const target = this.#chunkPath(key, index);
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    let descriptor;
    try {
      descriptor = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = null;
      fs.renameSync(temporary, target);
      fsyncDirectory(directory);
    } catch (error) {
      if (descriptor != null) fs.closeSync(descriptor);
      try {
        fs.unlinkSync(temporary);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      }
      throw error;
    }
  }
}
