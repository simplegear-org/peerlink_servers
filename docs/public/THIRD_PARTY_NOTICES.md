# Third-Party Notices

PeerLink Servers uses third-party open-source components. Their licenses remain
their own and are not changed by the PeerLink Servers AGPL-3.0-only licensing
transition.

## npm Dependencies

Primary direct dependencies from `package.json`:

- `better-sqlite3` 12.11.1 — MIT, including embedded SQLite in the public domain
- `express` 5.3.0 — MIT
- `google-auth-library` 10.9.1 — Apache-2.0
- `pg` 8.23.0 — MIT
- `uuid` 13.0.2 — MIT
- `ws` 8.23.2 — MIT

These values are taken from the current `package-lock.json`.

## Runtime Images and Services

The deployment stack references third-party runtime components:

- Node.js base images
- coturn
- HAProxy
- nginx
- certbot

Review the relevant Docker image and operating-system package metadata for exact
versions used by a deployment.
