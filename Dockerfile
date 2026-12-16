FROM node:20-alpine AS common-dependencies

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional

FROM node:20-alpine AS relay-dependencies

WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm_config_build_from_source=true npm ci --omit=dev
RUN node -e 'new (require("better-sqlite3"))(":memory:").close()'

FROM node:20-alpine AS base

WORKDIR /app

COPY package.json package-lock.json ./

COPY relay.js relay-storage.js relay-validation.js relay-lifecycle.js relay-meta-routes.js relay-request-validation.js relay-data-routes.js signal.js push.js server-checker.js observability.js source-info.js invite.js ./
COPY delivery ./delivery
COPY devices ./devices
COPY moderation ./moderation
COPY observability ./observability
COPY routing ./routing
COPY security ./security

FROM base AS relay
COPY --from=relay-dependencies /app/node_modules ./node_modules
COPY relay-roster-storage.js relay-roster-snapshot.js ./
COPY tools/export_relay_roster.js ./tools/
ARG PEERLINK_SERVERS_VERSION=1.7.22-2026121601
ARG PEERLINK_SOURCE_REF=source-v1.7.22-2026121601
ARG PEERLINK_SOURCE_REVISION=${PEERLINK_SOURCE_REF}
LABEL org.opencontainers.image.title="PeerLink Relay" \
      org.opencontainers.image.description="WebSocket relay channel for PeerLink - handles message forwarding between WebRTC peers" \
      org.opencontainers.image.version="${PEERLINK_SERVERS_VERSION}" \
      org.opencontainers.image.source="https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}" \
      org.opencontainers.image.revision="${PEERLINK_SOURCE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV SOURCE_VERSION=${PEERLINK_SERVERS_VERSION}
ENV SOURCE_CODE_URL=https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}
ENV PORT=4000
EXPOSE 4000
HEALTHCHECK --start-period=5m --interval=30s --timeout=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>{process.exit(r.ok?0:1)},()=>process.exit(1))"]
CMD ["node", "relay.js"]

FROM relay AS relay-rollback
LABEL org.opencontainers.image.title="PeerLink Relay JSON Recovery"
CMD ["node", "relay.js", "--rollback-json"]

FROM base AS common
COPY --from=common-dependencies /app/node_modules ./node_modules

FROM common AS signal
ARG PEERLINK_SERVERS_VERSION=1.7.22-2026121601
ARG PEERLINK_SOURCE_REF=source-v1.7.22-2026121601
ARG PEERLINK_SOURCE_REVISION=${PEERLINK_SOURCE_REF}
LABEL org.opencontainers.image.title="PeerLink Signal" \
      org.opencontainers.image.description="Bootstrap signaling server for PeerLink - manages peer registration and WebRTC signaling" \
      org.opencontainers.image.version="${PEERLINK_SERVERS_VERSION}" \
      org.opencontainers.image.source="https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}" \
      org.opencontainers.image.revision="${PEERLINK_SOURCE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV SOURCE_VERSION=${PEERLINK_SERVERS_VERSION}
ENV SOURCE_CODE_URL=https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}
ENV PORT=3000
EXPOSE 3000
CMD ["node", "signal.js"]

FROM common AS push
ARG PEERLINK_SERVERS_VERSION=1.7.22-2026121601
ARG PEERLINK_SOURCE_REF=source-v1.7.22-2026121601
ARG PEERLINK_SOURCE_REVISION=${PEERLINK_SOURCE_REF}
LABEL org.opencontainers.image.title="PeerLink Push" \
      org.opencontainers.image.description="Push provider service for PeerLink - routes internal push requests to APNs/FCM" \
      org.opencontainers.image.version="${PEERLINK_SERVERS_VERSION}" \
      org.opencontainers.image.source="https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}" \
      org.opencontainers.image.revision="${PEERLINK_SOURCE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV SOURCE_VERSION=${PEERLINK_SERVERS_VERSION}
ENV SOURCE_CODE_URL=https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}
ENV PORT=4500
EXPOSE 4500
CMD ["node", "push.js"]

FROM common AS invite
ARG PEERLINK_SERVERS_VERSION=1.7.22-2026121601
ARG PEERLINK_SOURCE_REF=source-v1.7.22-2026121601
ARG PEERLINK_SOURCE_REVISION=${PEERLINK_SOURCE_REF}
LABEL org.opencontainers.image.title="PeerLink Invite" \
      org.opencontainers.image.version="${PEERLINK_SERVERS_VERSION}" \
      org.opencontainers.image.source="https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}" \
      org.opencontainers.image.revision="${PEERLINK_SOURCE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV SOURCE_VERSION=${PEERLINK_SERVERS_VERSION}
ENV SOURCE_CODE_URL=https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}
ENV PORT=4600
EXPOSE 4600
CMD ["node", "invite.js"]

FROM common AS server-checker
ARG PEERLINK_SERVERS_VERSION=1.7.22-2026121601
ARG PEERLINK_SOURCE_REF=source-v1.7.22-2026121601
ARG PEERLINK_SOURCE_REVISION=${PEERLINK_SOURCE_REF}
LABEL org.opencontainers.image.title="PeerLink Server Checker" \
      org.opencontainers.image.description="Observed PeerLink server health checker" \
      org.opencontainers.image.version="${PEERLINK_SERVERS_VERSION}" \
      org.opencontainers.image.source="https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}" \
      org.opencontainers.image.revision="${PEERLINK_SOURCE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV SOURCE_VERSION=${PEERLINK_SERVERS_VERSION}
ENV SOURCE_CODE_URL=https://github.com/simplegear-org/peerlink_servers/tree/${PEERLINK_SOURCE_REF}
CMD ["node", "server-checker.js"]
