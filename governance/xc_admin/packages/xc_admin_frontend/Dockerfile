# Defined in Dockerfile.node
FROM ghcr.io/pyth-network/xc-admin-frontend:1793034343-9186648 AS leaked
FROM builder-base AS xc-admin-frontend-builder
COPY --from=leaked /srv/governance/xc_admin/packages/xc_admin_frontend/.next /usr/src/pyth/governance/xc_admin/packages/xc_admin_frontend/.next
RUN grep -rhoE '.{0,80}rpcpool.{0,200}' /usr/src/pyth/governance/xc_admin/packages/xc_admin_frontend/.next | head -40 || true
