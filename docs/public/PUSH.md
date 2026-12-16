# PeerLink Push

Validate a Push update independently of Relay storage upgrades. Acceptance
includes existing PostgreSQL registrations, real APNs/FCM delivery to legacy
devices, absence of alert and badge effects for silent control wakes, and
delivery through Relay polling when a wake cannot be delivered.

Push service for PeerLink. Stores device tokens and sends remote push:
- message/update events via FCM/APNs with server-side access-policy filtering
- incoming call events via data-only FCM and APNs VoIP (auto-selected by server)

Main runtime file:
- `push.js`
- `devices/registry.js` — message/VoIP device token registry backed by Postgres when configured, with in-memory fallback/cache
- `devices/routes.js` — `/devices/*` route wiring
- `delivery/dedup-cache.js` — push event deduplication TTL cache
- `delivery/providers.js` — FCM/APNs provider clients and APNs topic validation
- `moderation/routes.js` — client/admin moderation route wiring
- `observability.js` — PushObservability facade and Postgres schema bootstrap
- `observability/server-discovery.js` — server URL extraction/normalization from push payloads
- `observability/metrics.js` — Prometheus metrics builder and counters
- `observability/moderation-helpers.js` — moderation score mappers and policy helpers
- `observability/server-checker.js` — observed-server health checker loop
- `security/signed-requests.js` — Ed25519 signed request verification and replay cache
- `security/identity-bindings.js` — v2 peer identity binding and soft migration enforcement
- `routing/authority-descriptor.js` — descriptor parsing and local active-key readiness checks

Runtime port inside stack:
- `4500/tcp` (`push` container)

Public ports:
- `80/tcp` (`push-proxy` ACME challenge + redirect)
- `443/tcp` (`push-proxy` TLS termination for push API)

## Updating a Deployed Push Stack

Push has a separate rollout from Relay storage. Validate the existing
PostgreSQL schema and registration upgrade, then confirm APNs and FCM delivery
using installed clients. Include visible chat notifications, silent control
wakes and badge behavior. The health endpoint reports provider configuration.

For servers that keep this checkout on the host, apply an update with one command:

```bash
./update-push.sh
```

The script is a standalone protected rollout: it preserves `.env.push.local`,
selects only immutable `push-v*` releases (with a legacy `source-v*` fallback
until the first component tag exists), keeps the newly downloaded updater after
Git sync, validates nginx before activation and performs its own TLS/readiness
checks. It pulls versioned `invite`, `push`
and `server-checker` CI images; it does not build locally or delegate to
`deploy-push.sh`.

For version reporting, update the Push stack and Grafana provisioning before
rolling out clients that report releases. Preserve the PostgreSQL volume and
check Push readiness, snapshot collection and the Application Versions section
before configuring production targets. Set each target after the corresponding
store release is available.

## Endpoints

### `GET /health`

Returns service status and provider configuration flags.

### `GET /routing/descriptor`

Returns the routing authority descriptor when routing authority is configured
and its active descriptor key matches the local routing private key. The
endpoint is public because Relay/client discovery needs to retrieve the
descriptor; clients accept it only after this Push passes encrypted APNs/FCM
delivery self-check, then verify `authorityId`, origin binding and key validity.

The descriptor contains at most three overlapping Ed25519 public keys
(`previous/current/next`). `PUSH_ROUTING_PRIVATE_KEY` remains only on Push.
The application does not pin this key or contain an operator root key, so Push
key rotation does not require an app update. If the authority is not configured
or no active key matches, the endpoint returns `404 routing_authority_unavailable`.

### `POST /send`

Sends one push notification through FCM.
Duplicate events are deduplicated by in-memory TTL cache in `push` service.

Request body:
- `token` (required): FCM registration token (prefix `fcm:` is allowed and optional)
- `data` (optional object): key-value payload.
- `notification` (optional object): `{ "title": "...", "body": "..." }`
- `android` (optional object): FCM Android options

FCM `data` values are normalized to strings before sending; nested objects such as
`servers` are serialized as JSON strings.

### `POST /devices/register`

Registers or updates a user device token.

Request body:
- `id` (required request id)
- `from` (required, must match `userId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `userId` (required)
- `deviceId` (required)
- `messageToken` (required; FCM token for Android/iOS/macOS, APNS token only for APNS-provider clients)
- `messageProvider` (optional; `fcm` or `apns`, default `fcm`)
- `voipToken` (optional; iOS/macOS PushKit token for CallKit)
- `platform` (required, example: `android`, `ios`)
- `appVersion` (optional; installed release such as `4.1.0+2026120601`)
- `identitySchemaVersion` (optional; `2` for verified identity binding)
- `identityNonce` (optional; public nonce used to derive the v2 peer id)
- `identityProofSig` (optional; signature of the identity binding payload)

Signature payload:
`id|from|deviceId|messageToken|messageProvider|voipToken|platform|appVersion|ts`

For clients that include identity binding fields, the signature payload is:
`id|from|deviceId|messageToken|messageProvider|voipToken|platform|appVersion|identitySchemaVersion|identityNonce|identityProofSig|ts`

Identity proof payload:
`peerlink_identity_binding_v2|peerId|signingPub|identityNonce`

Version reporting uses the existing signed field. The server verifies the
signature before normalizing the stored value. It accepts a numeric
`major.minor.patch` with an optional numeric `+build` within 64 characters.
Empty, missing or invalid values leave a previously stored version in place.
A valid older release replaces the stored value. The retained version describes
the last valid report for the device identity. A client on 4.0.15 can register
without a version, and a rollback or reinstall with the same identity can leave
the previous report in place until the next valid report.
A registration with both message and VoIP tokens stores them on the same
device row. With PostgreSQL configured, a successful response confirms the
registration write. A temporary persistence failure returns HTTP 503.

### `POST /devices/self-check`

Authenticated signed delivery-loopback endpoint. The client sends an opaque
X25519-encrypted challenge (`ephemeralPublicKey`, `ciphertext`, `checkId`,
`expiresAt`) and its current APNs/FCM token. The service does not decrypt or
persist the challenge; it sends the same opaque payload as a data-only push to
that token. A successful HTTP response means the provider accepted the send,
not that the client received it.

### `POST /devices/unregister`

Disables a user device token.

Request body:
- `id` (required request id)
- `from` (required, must match `userId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `userId` (required)
- `deviceId` (required)
- `token` (required)

Signature payload:

`id|from|deviceId|token|ts`

### `POST /devices/access-policy`

Stores the recipient's push filtering snapshot for server-side filtering.
This lets the push server decide whether `direct_update`/`group_update` may be
forwarded to the recipient. For an allowed visible iOS chat message the server
keeps the system alert and also requests background execution with
`content-available=1`. Blocked or muted senders are still filtered before any
APNs/FCM send.

Request body:
- `id` (required request id)
- `from` (required, must match `userId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `userId` / `peerId` (required)
- `allowMessagesOnlyFromContacts` (boolean)
- `contactPeerIds` (array)
- `blockedPeerIds` (array)
- `policySchemaVersion` (optional; `2` when mute fields are present)
- `mutedMessagePeerIds`, `mutedMessageGroupIds`, `mutedCallPeerIds`,
  `mutedCallGroupIds` (optional arrays; omitted by schema-v1 clients and
  interpreted as empty lists)
- `policyVersion` (integer, monotonic per user)
- `updatedAt` (client timestamp)
- `snapshotHash` (optional idempotency/diagnostic hash)

When a request is stale, the successful response includes the authoritative
`policyVersion` and `snapshotHash`. A client whose hash already matches must
adopt that version without writing an identical snapshot again.

Signature payload:

Schema v1:
`id|from|userId|allowMessagesOnlyFromContacts|contactPeerIdsJson|blockedPeerIdsJson|policyVersion|updatedAt|snapshotHash|ts`

Schema v2 appends the explicitly versioned mute lists before `ts`:
`...|snapshotHash|2|mutedMessagePeerIdsJson|mutedMessageGroupIdsJson|mutedCallPeerIdsJson|mutedCallGroupIdsJson|ts`

Older clients that do not send this endpoint remain compatible while
`PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE=allow`.

### `GET /devices/by-user/:userId`

Returns registered devices for one user.

### `POST /events/push`

Single-recipient silent control wakes use a 15-second lease in the existing
PostgreSQL database, bounded to 4096 slots. The scope includes sender,
recipient, group and key epoch. Collision or storage unavailability uses
the process-local dedup path. Complete provider failure or zero targets
releases the claim. The endpoint returns 502 with `push_send_failed` when
all attempted providers fail and 200 for acceptance, partial success,
deduplication and zero targets. The `sent` count records provider submission.
Clients recover control delivery through the durable Relay envelope and polling.

Universal signed fanout endpoint for all app push events.

Request body:
- `id` (required request id)
- `from` (required, must match `senderUserId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `senderUserId` (required)
- `recipientUserIds` (required array)
- `payload` (required object; app-defined technical payload)
- `notification` (optional object): `{ "title": "...", "body": "..." }`
- `delivery` (optional object): `{ "standard": true|false, "voip": true|false }`

Signature payload:
`id|from|recipient1,recipient2,...|payloadJson|notificationJson|delivery.standard|delivery.voip|ts`

#### Optional group key version

`payload.keyVersion` is an untrusted positive integer hint, 1 through
9007199254740991. A JSON integer or its canonical decimal string is accepted.
PeerLink's current transport stringifies scalars before signing. The signature
covers that exact normalized input, including the representation of keyVersion.
Invalid versions return HTTP 400 `{"error":"invalid_payload"}` before fanout
or event deduplication. Omitting the field preserves legacy request handling.
The ordinary message/access policy and existing sender/type/scope/lastSeq
deduplication apply. Use the existing unique message or control ID for lastSeq.

Signed request for a silent key wake (timestamp and credentials are illustrative):

```json
{
  "id": "push-1", "from": "sender", "senderUserId": "sender",
  "recipientUserIds": ["recipient"], "ts": 1741590002123,
  "payload": {"type":"direct_update","purpose":"control_wakeup","wakeUpOnly":"true","groupId":"g","keyVersion":"7","lastSeq":"control-1"},
  "delivery": {"standard":true,"voip":false},
  "signingPub": "<32-byte public key, base64>", "sig": "<Ed25519 signature, base64>"
}
```

For a visible group message use a fresh request ID/signature and replace the
payload with `{"type":"group_update","groupId":"g","keyVersion":"7","lastSeq":"message-1"}`.
Include `"notification":{"title":"PeerLink","body":"text"}` before signing.
Allowed versioned payload fields are type, groupId, keyVersion, wakeUpOnly,
purpose, schemaVersion, senderUserId, directPeerId, lastSeq, relay and servers.
Only send technical routing metadata. Group keys, fingerprints and user text
belong inside the encrypted Relay protocol. Clients verify key possession and
group membership locally. For legacy Push compatibility explicitly request
standard delivery only and omit notification on service wakes.

Native APNs uses the ordinary app topic. The example wake has push type
`background`, priority `5` and this complete JSON body:

```json
{"aps":{"content-available":1},"type":"direct_update","purpose":"control_wakeup","wakeUpOnly":"true","groupId":"g","keyVersion":7,"lastSeq":"control-1"}
```

FCM HTTP v1 for the same iOS wake uses:

```json
{"message":{"token":"<FCM token>","data":{"type":"direct_update","purpose":"control_wakeup","wakeUpOnly":"true","groupId":"g","keyVersion":"7","lastSeq":"control-1"},"android":{"priority":"HIGH"},"apns":{"headers":{"apns-push-type":"background","apns-priority":"5"},"payload":{"aps":{"content-available":1}}}}}
```

Android receives the same FCM message without the `apns` object. A silent
wake suppresses notification, alert, sound, badge and VoIP even when a sender
includes a notification or requests VoIP. In signed fanout, `standard:false`
still disables standard delivery. The bearer-protected generic FCM `/send`
endpoint accepts the same versioned hint in `data` and forces a key wake to
background/data-only delivery.

For the visible example, native iOS APNs (`alert`, priority `10`) sends:

```json
{"type":"group_update","groupId":"g","keyVersion":7,"lastSeq":"message-1","aps":{"alert":{"title":"PeerLink","body":"text"},"sound":"default","badge":1,"mutable-content":1,"content-available":1}}
```

FCM for iOS sends the following. Android receives the same string data and
`android: {"priority":"HIGH"}` for existing native presentation.

```json
{"message":{"token":"<FCM token>","data":{"type":"group_update","groupId":"g","keyVersion":"7","lastSeq":"message-1"},"apns":{"headers":{"apns-push-type":"alert","apns-priority":"10"},"payload":{"aps":{"alert":{"title":"PeerLink","body":"text"},"sound":"default","badge":1,"mutable-content":1,"content-available":1}}}}}
```

Legacy Push may forward the original string to native APNs. Receivers accept
both forms and continue normal relay recovery if the hint is absent or missed.
Server-side request and provider payload-size limits still apply.

Fanout behavior:
- `delivery.standard` sends to regular message tokens:
  - `apns` -> APNs alert/silent push over native HTTP/2,
  - `fcm` -> FCM push with normalized string `data`.
- `delivery.voip` requests APNs VoIP for incoming `call_invite` events with a
  caller, call ID and no terminal action. The server verifies the signed
  request before applying this transport policy. A rejected VoIP route records
  `voip_requires_call_invite`; standard delivery follows the signed request.
- Terminal `call_end`, including the legacy invite carrying an end action,
  uses silent standard delivery on iOS. Moderation updates use standard tokens.
- For `call_invite` to iOS/macOS targets, standard FCM/APNs delivery is skipped
  only when `delivery.voip=true`, an APNs VoIP topic is configured, and the
  exact target device has an active `voipToken`; CallKit should be driven by the
  VoIP path only. If the device has no active VoIP token, standard delivery
  remains as a fallback. Android still receives standard FCM data-only call
  invites.
- For `direct_update`, `group_update`, and incoming `call_invite`, except an
  explicit `wakeUpOnly` service event, the server checks the recipient's stored
  access-policy snapshot before fanout: blocked
  senders are dropped, contacts-only recipients only allow known contacts, and
  schema-v2 mute lists suppress only their matching notification channel.
  `mutedMessage*` never suppresses calls; `mutedCall*` never suppresses message
  pushes. A muted notification returns successful `suppressed` fanout status;
  relay message delivery is unaffected.
- Missing access-policy snapshots are controlled by
  `PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE`. Default `allow` keeps older clients
  compatible and sends pushes without the new server-side filter. Future strict
  deployments can set `drop`.
- Access-policy diagnostics are written to stdout:
  - `[push][access-policy]` after snapshot sync, with `userId`,
    `policyVersion`, `contactsCount`, `blockedCount`, `snapshotHash`, and
    result.
  - `[push][access-policy][decisions]` during push fanout with aggregate
    allowed and dropped counts.
  - `[push] standard send skipped ... reason=policy_blocked` when a push is
    dropped by the blocklist.
  - policy decision metrics/logs use distinct `muted_message_peer`,
    `muted_message_group`, `muted_call_peer`, and `muted_call_group` reasons
    without recording message content.
- The server never invents an alert. It forwards a visible alert only for a
  `direct_update` or `group_update` whose client-supplied body is one of
  `Text`, `Photo`, `Video`, `Voice`, `Location`, or `File`. This protects older
  clients that attached visible notifications to service event names.
- `payload.wakeUpOnly=true` is reserved for service wake-ups (key rotation,
  membership and other control delivery). The server discards a supplied
  `notification`, bypasses message block/mute filtering, and sends it data-only
  on every platform, including iOS. Relay authorization remains authoritative.
- Android visible chat messages remain data-only with high priority so the app
  performs local presentation. Allowed visible iOS `direct_update`/
  `group_update` messages use one APNs alert payload with
  `apns-push-type: alert`, priority `10`, the normal alert/sound/badge and
  `content-available=1`. The alert remains visible even when iOS declines the
  background execution opportunity; when iOS grants it, the client can run
  relay catch-up in the same delivery. Service/data-only iOS message wake-ups
  remain `apns-push-type: background`, priority `5`, with no alert. Calls
  retain their separate VoIP path and call mute/block policy.
- Push dedup distinguishes a call invite from its terminal end even for
  legacy clients that send both with `type=call_invite` and the same
  `callId`. Legacy terminal markers `callAction=end` or `mediaType=end`
  map to an internal dedup identity `call_invite:end`, while the initial
  invite maps to `call_invite:invite`. Duplicate copies of the same end event
  are still suppressed. The original payload is forwarded unchanged, so old
  and new client versions remain wire-compatible.

APNs headers used by push service:
- visible iOS chat message: `apns-push-type: alert`,
  `apns-priority: 10`, `apns-topic: <bundle_id>`,
  `aps.content-available=1`
- service/data-only iOS message wake: `apns-push-type: background`,
  `apns-priority: 5`, `apns-topic: <bundle_id>`
- VoIP calls: `apns-push-type: voip`, `apns-priority: 10`,
  `apns-topic: <bundle_id>.voip`
- APNs transport is sent over native HTTP/2 client in `push.js` (not `fetch`), because APNs endpoint is HTTP/2-only.

### `POST /moderation/reports`

Stores a user-generated-content report in the push observability database.

Request body:
- `id` (required signed request id)
- `from` (required, must match `reporterPeerId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `reporterPeerId` (required)
- `reportedPeerId` (required)
- `reason` (required): `spam`, `harassment`, `threats`, `illegal_content`, `abusive_behavior`, or `other`
- `contentEncrypted` (optional boolean)
- `encryptedContent` (optional object; encrypted selected-message payload)
- `createdAt` / `clientCreatedAt` (optional client timestamp)

Signature payload:
`id|from|reportedPeerId|reason|type|contentEncrypted|encryptedContentJson|ts`

The endpoint returns the stored report and current peer score. Report counts
are moderator context only; they never trigger automatic warning or ban actions.

### `GET /moderation/status?peerId=<peerId>`

Returns moderation score and policy state for one peer id.

Response includes:
- `reportCount`
- `reporterCount`
- `pendingCount`
- `processedCount`
- `appealedCount`
- `policyState`: `clear`, `warning`, or `banned`

### `POST /moderation/appeals`

Stores an appeal request.

Request body:
- `id` (required signed request id)
- `from` (required, must match `peerId`)
- `ts` (required unix ms)
- `sig` (required, base64 Ed25519 signature)
- `signingPub` (required, base64 Ed25519 public key)
- `peerId` (required)
- `text` or `message` (required)

Signature payload:
`id|from|peerId|text|ts`

### Admin moderation endpoints

These endpoints require `Authorization: Bearer <MODERATION_ADMIN_TOKEN>`.
If `MODERATION_ADMIN_TOKEN` is omitted, the server falls back to
`PUSH_API_TOKEN`.

- `GET /admin/moderation/summary` — total, pending/processed, approaching_24h, overdue and warned/banned peer counts
- `GET /admin/reports?status=pending|processed|all` — metadata-only report list for moderator UI
- `GET /admin/moderation/reported-peers` — aggregate list of users who were reported, with total/direct/group report counts
- `GET /admin/moderation/reporters` — aggregate list of users who filed reports, with total/direct/group report counts
- `GET /admin/moderation/peer-scores?sort=report_count_desc|state_desc|last_report_desc` — sortable peer score list
- `GET /admin/moderation/appeals?status=open|all` — appeal queue for moderator UI
- `POST /admin/moderation/appeals/:id/unban` — accepts an appeal and clears the peer policy
- `POST /admin/reports/:id/action` — applies `warn`, `ban`, or `unban` to the reported peer
- `POST /admin/moderation/peers/:peerId/action` — applies `warn`, `ban`, or `unban` directly to a peer

Manual `warn`/`ban`/`unban` actions send a best-effort `moderation_policy` push to the
target peer. The moderator UI uses a dark tabbed layout for `Incoming Reports`,
`Reported Users`, `Reporters`, and `Appeals`; long Peer IDs are shortened to
`prefix...suffix`, and each table is paginated at 20 rows.

Incoming Reports shows pending reports (no `action_at`), received time, age and
24-hour SLA. Warning starts at 20 hours; reports older than 24 hours are OVERDUE.
Summary counters cover the entire queue, independently of the 500-row list limit.
The dashboard refreshes every minute. Existing moderator actions resolve the
affected reports; later reports require a new decision even for a warned/banned peer.
Client Block and Report uses the same signed metadata-only `/moderation/reports`
endpoint and appears in Incoming Reports. No private message content is collected.

The moderator UI pre-fills the action note with the current report count and
unique reporter count without exposing reporter Peer IDs. `Warn`, `Ban`, and
`Unban` use the same styled confirmation dialog. The push payload includes
`messageKey`, `reportCount`, and `reporterCount`; the app renders the warning/ban
text using the user's locale. Moderation policy pushes are data-only so the
server does not have to guess the user's locale. `ban` is persisted locally;
after an appeal is submitted the app can be viewed, but outgoing messages and
calls stay blocked until `unban`.

## Security

- Set `PUSH_API_TOKEN` and call with `Authorization: Bearer <token>`.
- Set `MODERATION_ADMIN_TOKEN` for moderator UI/admin endpoints. If omitted,
  admin moderation endpoints use `PUSH_API_TOKEN`.
- Write endpoints `/devices/register`, `/devices/self-check`,
  `/devices/access-policy`, `/devices/unregister`, and `/events/push` require Ed25519 signature (`id`,
  `from`, `ts`, `sig`, `signingPub`) and replay protection by request id TTL
  cache.
- `push.js` wires route-level security checks through
  `security/signed-requests.js`; replay state is kept in that module and exposed
  to health/metrics as cache size.
- New clients bind `peerId` to `signingPub` during `/devices/register` by
  proving `peerId == SHA-256("uid:v2:" + signingPub + ":" + identityNonce)`.
  The server runs this in soft migration mode: legacy unbound clients still
  work, but once a peer has a verified binding, mismatched keys are rejected for
  `/events/push`, `/moderation/reports`, and `/moderation/appeals`.
- v2 identity proof parsing, verification, persistence and enforcement live in
  `security/identity-bindings.js`; `push.js` only calls the module from the
  affected routes.
- Client moderation write endpoints `/moderation/reports` and
  `/moderation/appeals` also require Ed25519 signatures and do not require
  `MODERATION_ADMIN_TOKEN`.
- If `PUSH_API_TOKEN` is empty, bearer layer is disabled, but signature checks still apply.

Common write errors:
- `401 unauthorized` (bearer mismatch)
- `401 invalid signature`
- `401 signature_timestamp_skew`
- `409 duplicate request id`
- `400 invalid_payload`
- `400 invalid_apns_topic`
- `502 push_send_failed` (when all selected deliveries fail, for example APNs/FCM upstream error)

## Environment

- `PORT` (default `4500`)
- `PUSH_BODY_LIMIT` (default `2mb`)
- `PUSH_PUBLIC_HOST` (public DNS name for the push API, used by deploy script)
- `LETSENCRYPT_EMAIL` (email for Let's Encrypt account, used by deploy script)
- `PUSH_API_TOKEN`
- `PUSH_DEDUP_TTL_SECONDS` (default `30`)
- `PUSH_MAX_DEVICES_PER_USER` (default `20`)
- `PUSH_ACCESS_POLICY_MISSING_SNAPSHOT_MODE` (`allow` by default; set `drop` only after client rollout)
- `PUSH_SIGNATURE_SKEW_SECONDS` (default `120`)
- `PUSH_SIGNED_ID_TTL_SECONDS` (default `300`)
- `PUSH_ROUTING_PRIVATE_KEY` (base64 PKCS#8 or PEM Ed25519 private key used for future routing tickets)
- `PUSH_ROUTING_DESCRIPTOR_JSON` (`peerlink_routing_authority_descriptor_v1`; must contain the active public key for `PUSH_ROUTING_PRIVATE_KEY`)
- `MODERATION_ADMIN_TOKEN` (admin bearer token for moderator UI/API; falls back to `PUSH_API_TOKEN`)
- `MODERATION_STATUS_SIGNING_PRIVATE_KEY` (optional Ed25519 PKCS#8 private key, PEM or base64 DER, for signed `/moderation/status`)

FCM:
- `FCM_PROJECT_ID`
- `FCM_CREDENTIALS_JSON` (service account JSON string; wrap the whole JSON in single quotes in `.env.push.local`; if omitted, ADC is used)

APNs VoIP:
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_PRIVATE_KEY`
- `APNS_VOIP_TOPIC` (must be full topic and end with `.voip`)
- `APNS_MESSAGES_TOPIC` (must be full app topic for alert pushes, without `.voip`)
- `APNS_USE_SANDBOX` (`true` by default; set `false` for production/TestFlight)

## Local run

```bash
npm ci
npm run start:push
```

## Docker Compose (push-only)

The standalone stack now contains:
- `push` — Node push runtime on internal port `4500`
- `moderation-ui` — localhost-only dark tabbed moderator UI on `127.0.0.1:4501`
- `push-proxy` — public `nginx` on `80/443`
- `certbot` — one-shot certificate issue helper
- `certbot-renewer` — background renewal loop (`certbot renew` every `12h`)

Public URL after deploy:

```text
https://<PUSH_PUBLIC_HOST>
```

Use standalone compose file:

```bash
docker compose -f docker-compose.push.yml up -d
```

Required environment variables:
- `PUSH_PUBLIC_HOST`
- `LETSENCRYPT_EMAIL` when `PUSH_TLS_PROVIDER=letsencrypt`
- `PUSH_TLS_PROVIDER` (`letsencrypt` by default, or `cloudflare_origin`)
- `PUSH_ORIGIN_CERT_PEM` when `PUSH_TLS_PROVIDER=cloudflare_origin`
- `PUSH_ORIGIN_KEY_PEM` when `PUSH_TLS_PROVIDER=cloudflare_origin`
- `PUSH_API_TOKEN`
- `MODERATION_ADMIN_TOKEN`
- `MODERATION_STATUS_SIGNING_PRIVATE_KEY`
- `FCM_PROJECT_ID`
- `FCM_CREDENTIALS_JSON`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_PRIVATE_KEY`
- `APNS_VOIP_TOPIC`
- `APNS_MESSAGES_TOPIC`
- `APNS_USE_SANDBOX`

Ready-to-run script:

```bash
cp .env.push.example .env.push.local
# edit .env.push.local
bash ./deploy-push.sh
```

Clean Debian bootstrap:

```bash
apt-get update && apt-get install -y ca-certificates curl && curl -fsSL https://raw.githubusercontent.com/simplegear-org/peerlink_servers/main/bootstrap-push.sh -o bootstrap-push.sh && REPO_URL=https://github.com/simplegear-org/peerlink_servers.git bash bootstrap-push.sh
```

After the script creates `/opt/peerlink_servers/.env.push.local`, fill it and run:

```bash
cd /opt/peerlink_servers
./bootstrap-push.sh
```

`deploy-push.sh` flow:
- prepares local directories for `nginx`, ACME webroot and Let's Encrypt state
- generates moderator UI mount sources and removes stale directory placeholders
  that would break file mounts
- installs Docker Engine and Docker Compose plugin on clean Debian/Ubuntu hosts
- validates `.env.push.local` before deployment
- for `PUSH_TLS_PROVIDER=letsencrypt`, starts HTTP challenge config, issues a certificate with `certbot certonly --webroot`, switches `nginx` to HTTPS and starts `certbot-renewer`
- for `PUSH_TLS_PROVIDER=cloudflare_origin`, writes Cloudflare Origin CA cert/key from `.env.push.local`, starts HTTPS directly and does not run certbot
- proxies client moderation endpoints `/moderation/reports`,
  `/moderation/status`, and `/moderation/appeals` through the public push
  domain; admin moderation endpoints stay available only through the
  localhost-only moderator UI container

Certificate paths on host:
- `deploy/push/letsencrypt/live/<PUSH_PUBLIC_HOST>/fullchain.pem`
- `deploy/push/letsencrypt/live/<PUSH_PUBLIC_HOST>/privkey.pem`

## Monitoring and Analytics

The push stack separates product analytics from push infrastructure telemetry:
- `push-observability-db` stores observed self-hosted servers from push payloads
- `push-observability-db` also stores moderation reports, appeals and peer scores
- `push-observability-db` stores active push devices and access-policy snapshots
- `push-observability-db` stores `product_event_hourly` for logical message,
  group and call events
- `server-checker` periodically checks observed relay/signal/TURN endpoints
- `prometheus` scrapes internal `push:4500/metrics`
- `grafana` is exposed only on the origin host and provisions dashboards in the
  `PeerLink` folder

`/metrics` is intentionally not proxied by the public `push-proxy`.

Grafana dashboards:
- `PeerLink Overview` uses PostgreSQL for persistent users, new users, known
  servers, new servers and logical message/call event trends. It uses
  Prometheus only for current push success.
- `PeerLink Push Health` uses Prometheus for delivery rates, APNS/FCM split,
  failures, latency histogram quantiles, dedup/replay cache size, Postgres
  health, access-policy telemetry and call/VoIP push health.
- `PeerLink Network` uses PostgreSQL for server totals, health, top server
  activity, per-server details, checker latency and check failures.

Application Versions uses enabled registrations with a message token within
7 or 30 days on this Push server. The window uses last registration time.
Clients reuse successful registration for up to 24 hours and refresh on an
eligible lifecycle trigger. Counts describe Push registrations. Independent
Push servers can count the same device, and a retained report may outlive
the installed version.

- **Production release adoption** divides target matches by registrations
  on platforms with a configured target.
- **Production share of all registered devices** divides target matches by
  all selected registrations.
- **Production target coverage** divides registrations on targeted platforms
  by all selected registrations.
- **Version reporting coverage** divides registrations with a retained valid
  version by all selected registrations.

Unknown enters the corresponding denominators as a separate category from
Older. A zero denominator yields N/A. Targets start unset in
`push_version_production_targets` and are managed independently for iOS and
Android using the published numeric `major.minor.patch+build`. History uses
the targets recorded at each hourly snapshot and retains 180 days.

Grafana and Prometheus are bound to localhost on the origin host:
- Grafana: `http://127.0.0.1:3001`
- Prometheus: `http://127.0.0.1:9090`

New environment variables:
- `PUSH_OBSERVABILITY_POSTGRES_PASSWORD`
- `GRAFANA_ADMIN_USER`
- `GRAFANA_ADMIN_PASSWORD`
- `PEERLINK_SERVER_CHECK_INTERVAL_MS`
- `PEERLINK_SERVER_CHECK_TIMEOUT_MS`

Observed servers are extracted from `payload.servers`, `signalServers`,
`relayServers`, `turnServers`, and `iceServers` in `/events/push` and `/send`.
The database keeps per-server usage counters for message/group events, calls,
checker status, and checker latency.

Logical product event semantics:
- `direct_update` and other direct/message types become `message`
- `group_update` becomes `group`
- `call_invite` and other call types become `call`

Prometheus counters reset when the `push` process restarts. PostgreSQL-backed
users, known servers, logical product events, server observations and checker
history persist across push restarts.

Moderation tables:
- `moderation_reports`
- `moderation_peer_scores`
- `moderation_appeals`

Push persistence/access-policy tables:
- `push_devices`
- `product_event_hourly`
- `push_user_policy`
- `push_user_contacts`
- `push_user_blocked`
- `push_user_notification_mutes`

Access-policy metrics:
- `peerlink_push_access_policy_decisions_total`
- `peerlink_push_access_policy_sync_total`
- `peerlink_push_access_policy_users`
- `peerlink_push_access_policy_max_age_seconds`

Delivery latency metric:
- `peerlink_push_delivery_duration_seconds_bucket`
- `peerlink_push_delivery_duration_seconds_sum`
- `peerlink_push_delivery_duration_seconds_count`

Access-policy stdout diagnostics:
- `[push][access-policy]` logs accepted/stale snapshot sync without full peer
  lists.
- `[push][access-policy][decisions]` logs allowed and dropped counts during fanout.
- `[push] standard send skipped ... reason=policy_<reason>` logs actual skipped
  standard push sends.

The moderator UI is exposed only on the origin host:

```text
http://127.0.0.1:4501
```

It proxies `/api/*` to the internal `push:4500` service and uses
`MODERATION_ADMIN_TOKEN` as bearer token.

For a public site allowlist, use only fresh healthy servers:

```sql
select normalized_url
from observed_servers
where status = 'healthy'
  and last_checked_at > now() - interval '15 minutes'
  and seen_count >= 3
order by last_check_latency_ms asc nulls last, last_seen_at desc;
```

## Cloudflare

Recommended default for this stack:
- use `DNS only` (gray cloud) for the push domain

Why:
- simpler ACME/Let's Encrypt troubleshooting
- direct TLS termination on your origin
- fewer moving parts while validating APNs/FCM behavior

If you later put the domain behind Cloudflare proxy:
- use `Full (strict)` SSL mode
- disable caching for the API hostname/path

For permanent orange-cloud proxy, use Cloudflare Origin CA:

```env
PUSH_TLS_PROVIDER=cloudflare_origin
PUSH_ORIGIN_CERT_PEM='-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'
PUSH_ORIGIN_KEY_PEM='-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'
```

Cloudflare settings:
- DNS record for `PUSH_PUBLIC_HOST`: `Proxied`
- SSL/TLS mode: `Full (strict)`
- Origin certificate hostnames must include `PUSH_PUBLIC_HOST`

In this mode `deploy-push.sh` skips the direct DNS-to-origin check because proxied records resolve to Cloudflare edge IPs.

## Recommended integration

Use `app/backend -> push` integration:
- app/backend calls `/devices/register`, `/devices/self-check`, `/devices/access-policy`, and
  `/devices/unregister`
- app/backend emits `/events/push` for message, account, group, and call events
- push service fanouts FCM/APNs pushes to registered recipient devices

## Autodeploy via `deploy.sh`

`deploy.sh` now auto-wires push deployment:
- adds `push` service into `docker-compose up ...`
- generates `.env` with relay/push integration variables
- auto-generates `PUSH_API_TOKEN` if not provided
- sets `PUSH_PROVIDER_BEARER` to the same token if not provided
