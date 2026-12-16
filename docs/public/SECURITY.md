# Security

Relay roster retry receipts preserve the original grant and replay expiry.
A later owner-signed token can authorize an administrator only within the
committed policy and live grant of that replica. The Relay checks the owner
key, group, administrator, delegation version, permissions, protected members
and current transport membership. Both the token expiry and the original
local grant expiry apply. A known superseded operation is rejected even with
a fresh signature while its replay fence is retained. Use a verified offline
export and the matching rollback reader to retain the owner key pin, grant
policy, version and replay fences. SQLite access and rollback export stop on
a detected WAL integrity failure. [Relay storage and retention](RELAY.md#durable-storage-and-retention)

## Архитектурное решение 2026-12-13 — Lightweight Federated Transport

Серверы — независимый транспорт, включая будущую передачу ordinary/control
envelope между непересекающимися пулами. Приложения владеют составом групп,
ролями, ревизиями, разрешением конфликтов и ключами. Relay выполняет
authenticated routing, durable STORE/FETCH/ACK, bounded retry, TTL, dedup,
quotas и транспортную проверку identity/signature/access. Legacy roster —
производный cache для transport admission, не источник истины.
Нельзя ослаблять действующие проверки без безопасной совместимой замены.
Server-authoritative roster, Raft/Multi-Raft, per-group consensus/heartbeat,
server key-epoch decisions и глобальная репликация отменены.
Целевой контракт не означает, что federation уже реализована.


Security reports are evaluated against current supported PeerLink Servers
releases.

Do not report sensitive security vulnerabilities through public GitHub Issues.

Please use GitHub Private Vulnerability Reporting when available.

For the currently published source version, see `SOURCE_SNAPSHOT.md`.

The Relay roster cache persists owner key pins, grant version, scope,
per-admin policy commitments, accepted signatures, known operation IDs and
expiry fences in one transaction per group. An accepted versioned empty set
has a local scope commitment like any other accepted set. An older snapshot
with no commitment and no retained grants provides no proof of revocation.
Legacy operation IDs carry no
client revision or causal proof.
Protected downgrade requires a snapshot reader that preserves these fences.
