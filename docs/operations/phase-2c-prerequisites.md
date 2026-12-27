# SA Chat — Phase 2C.0: Production Prerequisite Procedure (`sachat-prod` / `sachat.me`)

> **Local-only guide.** Do not run any initialization step or commit secrets/certificates until Phase 2C is explicitly approved.

## 1. Secure Local-Only `.env.prod` Creation

Create `.env.prod` outside version control (ignored by `.gitignore`: `.env.*`) with restrictive permissions:

```bash
# In WSL2 Ubuntu / Linux:
umask 077
cp .env.prod.example .env.prod
chmod 600 .env.prod

# Generate a fresh 256-bit random password (do NOT paste into git or chat):
openssl rand -hex 32
```

Set inside `.env.prod`:
- `SYNAPSE_DB_PASSWORD=<fresh-random-value>`
- `SYGNAL_VAPID_CONTACT_EMAIL=<production-admin-email>`
- Verify `SYNAPSE_SERVER_NAME=sachat.me`, `MATRIX_PUBLIC_BASEURL=https://sachat.me/`, `SA_CHAT_DOMAIN=sachat.me`
- Verify `COMPOSE_PROJECT_NAME=sachat-prod`, `PROD_INTERNAL_SUBNET=172.30.252.0/24`, `CADDY_STATIC_IP=172.30.252.10`, `SYGNAL_SUBNET=172.30.251.0/28`, `SYNAPSE_PUSH_STATIC_IP=172.30.251.2`, `SYGNAL_STATIC_IP=172.30.251.10`.

Store an **encrypted copy** of `.env.prod` separately in a password manager / off-host vault.

## 2. Cloudflare Origin CA Certificate & Private Key

In the Cloudflare Dashboard for `sachat.me`:
1. Navigate to **SSL/TLS → Origin Server → Create Certificate**.
2. Keep hostnames: `sachat.me` (and optionally `*.sachat.me`).
3. Key type: ECDSA (P-256) or RSA (2048); validity as approved (e.g., 15 years).
4. Save locally (ignored by `.gitignore`: `ops/caddy/certs/` and `*.key`):
   - Certificate → `ops/caddy/certs/sachat.me.crt` (`chmod 644`)
   - Private key → `ops/caddy/certs/sachat.me.key` (`chmod 600`)
5. Verify the key matches the certificate (without printing the key):
   ```bash
   openssl x509 -noout -modulus -in ops/caddy/certs/sachat.me.crt | openssl sha256
   openssl rsa  -noout -modulus -in ops/caddy/certs/sachat.me.key | openssl sha256
   ```
   *(For ECDSA keys, compare `openssl x509 -noout -pubkey` and `openssl pkey -pubout` SHA-256 hashes.)*
6. Configure the existing Cloudflare Tunnel (`sachat-wsl`) origin entry for `sachat.me` (only after Phase 2C approval):
   - Service URL: `https://127.0.0.1:18443`
   - `originServerName: sachat.me`
   - `noTLSVerify: false` (**never** disable TLS verification)

## 3. Post-Startup `CADDY_TRUSTED_PROXIES` Verification (Required After Phase 2C Start)

`ops/caddy/Caddyfile.prod` defaults to `CADDY_TRUSTED_PROXIES=172.30.252.1` (the `sachat_prod_internal` Docker bridge gateway). After the controlled startup of `sachat-prod` and `cloudflared`:

1. Confirm the actual `sachat_prod_internal` gateway IP:
   ```bash
   docker network inspect sachat_prod_internal --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'
   ```
2. Send a single test request through `https://sachat.me/_matrix/client/versions`.
3. Inspect the corresponding access-log entry in `web` (`sachat-prod` Nginx) and `synapse`:
   - **Expected:** The logged client IP is your real public IP (from Cloudflare's `CF-Connecting-IP`), **not** `172.30.252.1`, `172.30.252.10`, or `127.0.0.1`.
4. Send a spoofed-header check directly against `127.0.0.1:18443` (with `X-Forwarded-For: 203.0.113.99` and `CF-Connecting-IP: 203.0.113.99`):
   - **Expected:** Because `127.0.0.1` arrives via Docker bridge gateway, verify Caddy only accepts `CF-Connecting-IP` from the exact `cloudflared` hop (if `cloudflared` runs on the host and hits `127.0.0.1:18443`, `172.30.252.1` is expected; if `cloudflared` later moves into a dedicated container, narrow `CADDY_TRUSTED_PROXIES` to that container's exact static IP).
5. If the observed gateway IP differs from `172.30.252.1`, update `CADDY_TRUSTED_PROXIES` in `.env.prod` and recreate only `caddy`.
