# SA Chat — External Staging Server Architecture, DNS & HTTPS Guide

## 1. Server Sizing (Derived from `docker-compose.yml`)

Sum of container limits in `docker-compose.yml`:
- `postgres`: `512m` RAM, `1.0` CPU
- `matrix-postgres`: `512m` RAM, `1.0` CPU
- `synapse`: `1024m` RAM, `1.5` CPU
- `redis`: `256m` RAM, `0.5` CPU
- `api` (FastAPI): `512m` RAM, `1.0` CPU
- `web` (Nginx + React bundle): `256m` RAM, `0.5` CPU
- `caddy` (HTTPS reverse proxy): `256m` RAM, `0.5` CPU
- `migrate` (transient): `256m` RAM, `0.5` CPU

**Steady-state container RAM sum:** `3,328 MiB` (~`3.25 GiB`).

| Resource | Minimum (Staging) | Recommended (Staging / Pre-Prod) | Notes |
| --- | --- | --- | --- |
| **OS** | Ubuntu 24.04 LTS (64-bit) | Ubuntu 24.04 LTS (64-bit) | Docker Engine + Compose v2 plugin |
| **CPU** | 2 vCPU | 4 vCPU | `vite build` + Synapse Rust/Python startup + `pg_dump` |
| **RAM** | 4 GB (+ 2 GB swap) | 8 GB | Accommodates `3.25 GiB` container limits + OS + build spikes |
| **Disk** | 40 GB SSD | 80–100 GB NVMe SSD | OS + images (~8 GB) + volumes + local backup staging |
| **Bandwidth** | 100 Mbps / 1 TB/mo | 1 Gbps / 2+ TB/mo | Encrypted attachments (`MAX_UPLOAD_BYTES=104857600`) + WASM/fonts |

## 2. Host Hardening & Firewall (UFW)

- **SSH**: Key-based authentication only (`PasswordAuthentication no`, `PermitRootLogin no`).
- **UFW Inbound Ports**:
  - `22/tcp` (SSH, restrict to operator IP/VPN where possible)
  - `80/tcp` (Caddy HTTP-01 ACME challenge + permanent `308` HTTPS redirect)
  - `443/tcp` (Caddy HTTPS + WSS)
- **Internal Services**: `docker-compose.prod.yml` resets host `ports` on `postgres`, `matrix-postgres`, `redis`, `synapse`, `api`, and `web`. Do **not** expose `5432`, `6379`, `8000`, `8008`, or `8448` publicly.

## 3. DNS, Caddy ACME & Matrix Routing

Do not invent a domain. Replace `<STAGING_DOMAIN>` with your real staging FQDN:

1. **DNS Records**:
   - `A` record: `<STAGING_DOMAIN>` → `<STAGING_SERVER_IPV4>`
   - `AAAA` record (if IPv6 enabled): `<STAGING_DOMAIN>` → `<STAGING_SERVER_IPV6>`
2. **Caddy ACME (`ops/caddy/Caddyfile.prod`)**:
   - `SA_CHAT_DOMAIN=<STAGING_DOMAIN>` enables automatic Let's Encrypt TLS certificate issuance stored in the `caddy_data` volume.
   - `Strict-Transport-Security "max-age=31536000; includeSubDomains"`, `CSP`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff` are enforced on HTTPS responses.
3. **Reverse Proxy & WebSocket Routing (`nginx.conf`)**:
   - `/` → React SPA (`index.html`)
   - `/api/` → `http://api:8000/api/`
   - `/ws` → `http://api:8000/api/v1/ws` (HTTP/1.1 `Upgrade` + `Connection: upgrade`)
   - `/_matrix/` → `http://synapse:8008/_matrix/`
   - `/_synapse/` → `http://synapse:8008/_synapse/`
4. **Matrix Identity & Federation**:
   - Set `MATRIX_SERVER_NAME=<STAGING_DOMAIN>` and `MATRIX_PUBLIC_BASEURL=https://<STAGING_DOMAIN>/` **before** first Synapse startup (`MATRIX_SERVER_NAME` is immutable once initialized).
   - Federation (`8448`) is intentionally omitted in `docker-compose.prod.yml` for private single-homeserver staging.
