# PeerLink Relay

PeerLink relay service for signed envelope delivery and encrypted blob transport.

https://github.com/simplegear-org/peerlink_servers.git

## What it does

- Accepts relay envelopes from peers
- Stores pending messages for recipients
- Returns queued messages via polling endpoint flow
- Supports acknowledgement and cleanup of delivered messages
- Supports encrypted blob upload/download (single and chunked upload modes)
- Supports relay-driven push hints with dedupe handled by push service

Presence (online/last-seen) is implemented by the signaling service (`signal.js`) via `peers_request`/`peers` snapshots and push `presence_update` frames.

## Exposed port

- `4000/tcp`

## Main runtime file

- `relay.js`

## Runtime structure

`relay.js` is the composition entrypoint. HTTP data routes live in
`relay-data-routes.js`; metadata/probe routes, request validation, signature
validation and retention lifecycle are isolated in their corresponding
`relay-*.js` modules. This is an internal boundary only: relay HTTP endpoints
and payloads remain compatible. Internal incomplete-upload snapshots from older
releases are migrated on startup as described below.

The relay Docker target copies every `relay-*.js` runtime module explicitly.
After changing that module set, publish a new immutable release image; an
already published version tag cannot be repaired in place.

## Durable storage and retention

`relay-storage.js` persists relay messages, blobs, incomplete chunk uploads,
group membership and ACK tombstones in `RELAY_DATA_DIR` (default
`data/relay`). Docker Compose uses the `relay-data` named volume, so ordinary
container recreation does not erase relay replicas.

Messages, blobs and upload metadata snapshots are written through a
same-directory temporary file, `fsync` and atomic rename. Each incomplete
upload chunk is stored in its own crash-safe file; the metadata snapshot keeps
only chunk indexes, preventing later chunks from repeatedly rewriting the full
media payload. Interrupted temporary files are discarded on startup. Relay
also migrates legacy snapshots that embed chunk bytes without data loss.
Expired messages, blobs and incomplete uploads are pruned by their TTL;
membership defaults to 30 days and leaves a bounded expiry tombstone until a
signed owner update restores it. Tune `RELAY_ACK_TOMBSTONE_TTL_SECONDS`,
`RELAY_GROUP_MEMBERSHIP_TTL_SECONDS` and
`RELAY_GROUP_MEMBERSHIP_EXPIRED_TOMBSTONE_TTL_SECONDS` only when the matching
retention policy is understood.

### Signed message retention

Direct STORE and group fanout verify their existing Ed25519 signature, including
`ts` (Unix milliseconds) and `ttl` (whole seconds). The message admission limit
is `RELAY_MAX_MESSAGE_TTL_SECONDS`, an integer from 1 through 2592000,
default 2592000. Invalid configuration stops startup. New requests always
require TTL. `RELAY_TTL_SECONDS` still defaults to 86400.

The persisted deadline is `expiresAtMs = ts + ttl * 1000`. STORE returns
HTTP 400 `{"error":"invalid ts/ttl"}` for non-positive, fractional or excessive
TTL, timestamps over 120 seconds ahead, or a deadline at or before server time.
Every replica calculates the same deadline from the same signed bytes. A
duplicate before expiry leaves the first record intact. FETCH prunes at the
deadline. Senders must keep the original timestamp/signature during replay.

| Client envelope | Signed TTL in seconds |
| --- | ---: |
| Encrypted direct groupKey or groupKeyAck | 2592000 |
| groupKeyRequest or ordinary chat | 86400 |

Relay treats payloads as opaque. Blob uploads (including 30-day prekey bundles),
media chunks and membership use their existing independent retention policies.
On upgrade, a queued legacy record still inside its old admission-time retention
window acquires its original signed deadline. Legacy records without TTL use
their original insertion time plus the global default. Startup discards expired
rows and reconciles queued messages covered by persisted ACKs.

ACK writes its tombstone before removing the envelope. For a known message it
covers the later of the original expiry and acknowledgement time plus
`RELAY_ACK_TOMBSTONE_TTL_SECONDS` (defaults to the global TTL). For an unknown
message it covers the larger of the configured tombstone TTL and 30 days plus
120 seconds of sender clock skew, starting at the earlier of receipt time and
signed ACK time plus 120 seconds. Repeating a live ACK preserves its deadline.
Old numeric and object tombstones migrate conservatively from their original
ACK time. Persistent GC reclaims expired entries. At 100000 live entries a
new ACK returns retryable HTTP 503 `{"error":"ack capacity reached"}` before
message removal. Transport ACK acknowledges one recipient's Relay delivery.
The recipient client owns durable group-key confirmation.

## Relay HTTP API

### `GET /health`

Returns service status:

```json
{
  "ok": true,
  "ts": 1741590002123
}
```

### `GET /relay/capabilities`

Returns backward-compatible relay capability metadata. Current durable relay
replication advertises `features.multiReplicaSafe=true`. Routed transfer,
streaming transfer and routing-authority discovery are explicitly unavailable
until their authenticated protocols are deployed (`messageTransfer=false`,
`blobTransfer=false`, `streamingBlobTransfer=false`,
`routing.ready=false`). Clients must keep normal store/fetch behavior when a
legacy relay omits these fields or reports routing unavailable.

Returns protocol-level server capabilities without requiring a signed relay
request. This endpoint is intended for client compatibility checks and should
be used in addition to `/health`.

Example response:

```json
{
  "ok": true,
  "service": "peerlink-relay",
  "protocolVersion": "1",
  "source": {
    "project": "PeerLink Servers",
    "version": "1.7.17-2026112401",
    "license": "AGPL-3.0-only",
    "source": "https://github.com/simplegear-org/peerlink_servers/tree/source-v1.7.17-2026112401"
  },
  "features": {
    "health": true,
    "probe": true,
    "store": true,
    "fetch": true,
    "ack": true,
    "groupStore": true,
    "groupMembersUpdate": true,
    "blobUpload": true,
    "blobChunkUpload": true,
    "blobDownload": true,
    "multiReplicaSafe": true,
    "perEnvelopeTtl": true,
    "messageTransfer": false,
    "blobTransfer": false,
    "streamingBlobTransfer": false
  },
  "limits": { "maxMessageTtlSeconds": 2592000 },
  "routing": {
    "authorityDiscovery": false,
    "ready": false,
    "transferProtocolVersion": null
  },
  "auth": {
    "storeRequiresEd25519Signature": true,
    "ackRequiresEd25519Signature": true,
    "groupStoreRequiresEd25519Signature": true,
    "groupMembersUpdateRequiresEd25519Signature": true,
    "blobUploadRequiresEd25519Signature": true,
    "blobUploadCompleteRequiresEd25519Signature": true
  },
  "query": {
    "fetchRecipientParam": "to",
    "fetchCursorParam": "cursor",
    "fetchLimitParam": "limit"
  },
  "ts": 1741590002123
}
```

The example uses this checkout's package version and a sample timestamp. Each
deployment returns its own source metadata and current Unix milliseconds.
Confirm 30-day support independently for each successful replica using
`features.perEnvelopeTtl === true` and `limits.maxMessageTtlSeconds >= 2592000`.
Either field missing means unconfirmed. A legacy relay accepts the same wire
request but may prune after 24 hours. A reduced-cap relay rejects requests
above its advertised limit. Clients count only capable successful replicas
towards a long-retention claim and keep their normal recovery path.

### `POST /relay/probe`

Lightweight protocol probe that validates basic relay compatibility without
requiring a real signed envelope and without mutating relay state.

Example request:

```json
{
  "v": "1",
  "client": "peerlink-health-check"
}
```

Example success response:

```json
{
  "ok": true,
  "service": "peerlink-relay",
  "protocolVersion": "1",
  "ts": 1741590002123
}
```

If the client sends an unsupported protocol version, the relay returns `400`:

```json
{
  "error": "unsupported protocol version",
  "supported": ["1"]
}
```

### `POST /relay/store`

Stores an envelope for recipient delivery queue.

Required body fields:

- `id` (string)
- `from` (string)
- `to` (string)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `payload` (base64)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

`id|from|to|ts|ttl|` + raw decoded `payload` bytes

Example body (replace the timestamp, ciphertext, public key and signature
together before sending):

```json
{"id":"m-1","from":"sender","to":"recipient","ts":1741590002123,"ttl":2592000,"payload":"AQI=","sig":"<Ed25519 signature, base64>","signingPub":"<32-byte public key, base64>"}
```

### `POST /relay/group/store`

Stores one signed envelope and fan-outs it to multiple recipients.

Required body fields:

- `id` (string)
- `from` (string)
- `groupId` (string)
- `recipients` (array of recipient peerIds)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `payload` (base64)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

`id|from|groupId|recipient1,recipient2,...|ts|ttl|` + raw decoded `payload` bytes

Server-side membership checks:

- sender (`from`) must be a current group member
- each recipient in `recipients[]` must be a current group member
- if group membership is unknown yet, relay bootstraps initial membership as:
  `from + recipients[]`
- bootstrapped membership is provisional; a later signed
  `/relay/group/members/update` from the real owner can replace that owner

Push behavior:
- relay does not send push itself
- clients send `group_update` through the push service only after a successful
  group relay store

### `POST /relay/push/register` (internal)

Registers `peerId -> FCM token` mapping used by relay push sender.

Body:
- `peerId` (string)
- `token` (string)

### `POST /relay/push/unregister` (internal)

Removes `peerId -> FCM token` mapping.

Body:
- `peerId` (string)
- `token` (string)

### `GET /relay/push/health` (internal)

Returns push-subsystem status (`providerConfigured`, `registeredPeers`).

Internal API auth:
- set `PUSH_INTERNAL_TOKEN` and pass `Authorization: Bearer <token>`.

### `POST /relay/group/members/update`

Updates authoritative group membership on relay.

Required body fields:

- `id` (string)
- `from` (string; equals `ownerPeerId` for an owner update, or the delegated administrator)
- `groupId` (string)
- `ownerPeerId` (string)
- `memberPeerIds` (array of peerIds)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

Owner update: `id|from|groupId|ownerPeerId|member1,member2,...|ts|ttl`.

An owner that sets or revokes administrator delegations also sends integer
`delegationVersion >= 0`; that value is part of its v3 signed payload:

`v3|id|from|groupId|ownerPeerId|member1,member2,...|ts|ttl|delegationVersion`

Delegated administrator update additionally carries `memberAction` (`add` or
`remove`), `changedPeerIds`, and `adminDelegation`. The delegation is an
owner-signed token containing `groupId`, `adminPeerId`, exactly the permitted
membership actions, expiry, version, and `protectedPeerIds`. The relay verifies
the owner signature on the token and the administrator signature on the v2
update payload, requires an exact membership delta, and rejects changes to the
owner or any protected peer. The relay does not persist an administrator list.

`adminDelegation` fields:

- `version: 1`
- `groupId`, `adminPeerId`
- `permissions`: `members:add` and/or `members:remove`
- `expiresAtMs`, `delegationVersion`, `protectedPeerIds`
- `ownerSigningPub`, `ownerSig`

The owner signature payload is:

`v1|groupId|adminPeerId|permission1,permission2,...|expiresAtMs|delegationVersion|protectedPeer1,protectedPeer2,...`

PeerLink clients issue these tokens with `expiresAtMs` set 999 days after
issuance. `delegationVersion` is owned and advanced only by the group-owner
client; relay verifies it as part of the signed token but does not persist or
compare the numeric value.

The administrator signs the complete v2 update, including the delegation
identity:

`v2|id|from|groupId|ownerPeerId|member1,member2,...|ts|ttl|memberAction|changedPeer1,changedPeer2,...|delegationVersion|expiresAtMs|ownerSig`

Every peer-id and permission list in these payloads is canonicalized as
trimmed, unique, lexicographically sorted values before signing or checking.
The owner advances the signed `delegationVersion` locally in a v3 owner
membership update and includes `adminDelegations`: the complete current set of
owner-signed administrator tokens. Relay does not store or compare the version;
it retains only the current token identities (signature, expiry, and embedded
version) with membership to reject a removed or replaced administrator token.
Consequently, removing an administrator is atomic: its old token no longer
matches the owner-published current token set.

If the relay only has provisional membership created by `/relay/group/store`,
this signed owner update replaces the provisional owner. Once an owner update
has been accepted, further updates with a different `ownerPeerId` are rejected
with `409 owner mismatch`.

### `POST /relay/blob/upload`

Stores one encrypted blob payload (single-shot upload).

Required body fields:

- `id` (string, blob id)
- `from` (string)
- `groupId` (string)
- `fileName` (string)
- `mimeType` (string or empty string)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `payload` (base64)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

`id|from|groupId|fileName|mimeType|ts|ttl|` + raw decoded `payload` bytes

Membership:

- blob upload is storage-only and does not enforce group membership
- group delivery authorization is enforced later by `/relay/group/store`

### `POST /relay/blob/upload/chunk`

Stores one chunk for a blob upload session.

Required body fields:

- `id` (string, blob id)
- `from` (string)
- `groupId` (string)
- `fileName` (string)
- `mimeType` (string or empty string)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `chunkIndex` (number, 0-based)
- `totalChunks` (number)
- `payload` (base64 chunk bytes)

Membership:

- chunk upload is storage-only and does not enforce group membership
- group delivery authorization is enforced later by `/relay/group/store`

### `POST /relay/blob/upload/complete`

Finalizes chunked blob upload and materializes the blob.

Required body fields:

- `id` (string, blob id)
- `from` (string)
- `groupId` (string)
- `fileName` (string)
- `mimeType` (string or empty string)
- `ts` (number, unix ms)
- `ttl` (number, seconds)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

`id|from|groupId|fileName|mimeType|ts|ttl|` + raw reassembled blob bytes

Membership:

- chunk completion is storage-only and does not enforce group membership
- group delivery authorization is enforced later by `/relay/group/store`

### `GET /relay/blob/:blobId`

Fetches stored blob metadata and base64 payload by blob id.

### `GET /relay/fetch?to=<recipient>&cursor=<id>&limit=<n>`

Fetches queued envelopes for recipient.

- `to` is required
- `cursor` is optional
- `limit` default is `50`, max is `500`

Response:

```json
{
  "messages": [],
  "cursor": "last-envelope-id-or-null"
}
```

### `POST /relay/ack`

Acknowledges successful delivery and removes only the matching message from
the recipient queue. ACK never removes blobs: encrypted media remains
available until its own blob TTL expires.

Required body fields:

- `id` (string)
- `from` (string)
- `to` (string)
- `ts` (number, unix ms)
- `sig` (base64 Ed25519 signature)
- `signingPub` (base64 Ed25519 public key, 32 bytes)

Signature payload for verification:

`id|from|to|ts`

## Signature validation behavior

- Invalid body/field types return `400`
- Protocol probe version mismatch returns `400`
- Signature verification failure returns `401` with `{"error":"invalid signature"}`
- Membership violation returns `403`
- Owner mismatch on membership update returns `409`
- Missing, expired, revoked or insufficient administrator delegation returns
  `403`; malformed delegation returns `400`; a non-matching membership delta
  returns `409`
- Valid requests are accepted and processed

## Local run

### Rolling upgrade

1. Publish new immutable server and push component images through the existing
   release process. Record the running tags, Compose project/volume names and
   effective TTL settings. Take a consistent backup of each Relay data volume
   while its writer is stopped and a restorable backup of Push PostgreSQL.
2. Update one Relay with the protected `update-server.sh` workflow, keeping
   the same Compose project, volume and `RELAY_DATA_DIR`. Verify health, source,
   retention restore and capabilities, then exercise signed STORE/FETCH/ACK on
   synthetic data. Repeat for each replica while the others serve traffic.
3. Update Push with `update-push.sh`, preserving its environment, Postgres
   volume and registry. Verify health, signed legacy fanout, versioned alert
   and data-only delivery to test devices before enabling client hints.
4. If readiness or restore fails, stop the rollout at that node and preserve
   its volume. An older Relay may prune long-lived rows on startup. Use a
   consistent backup in an isolated volume for rollback validation and reconcile
   post-backup writes before resuming. Never clear the live volume.

```bash
npm install
npm run start:relay
```

Push env variables:
- `PUSH_PROVIDER_URL` (required to actually send push, receives `{ token, data }`)
- `PUSH_PROVIDER_BEARER` (optional bearer for provider endpoint)
- `PUSH_PROVIDER_HMAC_SECRET` (optional shared secret for relay->push HMAC)
- `PUSH_INTERNAL_TOKEN` (optional bearer protection for relay internal push API)

## Docker target

The image is built from `Dockerfile` target:

- `relay`
