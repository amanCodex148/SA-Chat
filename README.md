# SA Chat

SA Chat is a React + TypeScript web messenger using the Matrix client protocol and Synapse homeserver. Direct rooms are created encrypted with Matrix Megolm. Message text is encrypted by the Matrix Rust/WASM crypto implementation in the browser, and attachments are encrypted in the browser before upload. FastAPI, PostgreSQL, and Redis remain in the repository for application APIs and future features; the old FastAPI message relay stays disabled and is no longer used by the chat UI.

## Local development

Requirements: Docker Desktop with Compose and WSL 2, Node.js 22+, and pnpm 11. The homeserver image uses PostgreSQL; Docker Desktop must be running before the stack can start.

1. Copy `.env.example` to `.env` and set unique random values for `JWT_SECRET`, `POSTGRES_PASSWORD`, and `SYNAPSE_DB_PASSWORD`.
2. Keep `MATRIX_SERVER_NAME=localhost` for local development. A Matrix server name becomes part of every account ID and cannot be changed after the homeserver has data.
3. For local development (with localhost-only HTTP/API/Synapse bindings on `127.0.0.1`), run `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build` from this directory and open [http://localhost:8080](http://localhost:8080) or [https://localhost:8443](https://localhost:8443). For production deployments, set `ENVIRONMENT=production`, `SA_CHAT_DOMAIN`, and strong secrets in `.env`, then run `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`.
4. Create the first Matrix administrator with `docker compose exec synapse register_new_matrix_user -c /data/homeserver.yaml http://localhost:8008 -a -u saadmin`. The command prompts for a password. The homeserver creates a private registration shared secret in its persistent data volume for this administrative bootstrap; that secret is not exposed to the web client.
5. Create one limited-use invitation token for a new user. In PowerShell, enter the administrator password securely, log in, then call Synapse's registration-token Admin API:

```powershell
$secure = Read-Host -AsSecureString "SA Chat admin password"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $login = Invoke-RestMethod -Method Post -Uri "http://localhost:8080/_matrix/client/v3/login" -ContentType "application/json" -Body (@{ type = "m.login.password"; identifier = @{ type = "m.id.user"; user = "saadmin" }; password = $plain } | ConvertTo-Json -Depth 4)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
$headers = @{ Authorization = "Bearer $($login.access_token)" }
$invite = Invoke-RestMethod -Method Post -Uri "http://localhost:8080/_synapse/admin/v1/registration_tokens/new" -Headers $headers -ContentType "application/json" -Body '{"uses_allowed":1}'
$invite.token
Remove-Variable plain, login, headers, invite, secure, ptr
```

The printed token can be entered once in SA Chat’s account-creation form. Synapse registration is invite-only and rate-limited by default. The endpoint and `uses_allowed` field are documented in the [Synapse registration token API](https://element-hq.github.io/synapse/latest/usage/administration/admin_api/registration_tokens.html).

### Secure access from a phone on the LAN

The web service also has an HTTPS endpoint at `https://10.154.84.77:8443`. Caddy creates a private local CA; browsers will not trust it until you install that CA on the phone. Transfer `ops/caddy/sa-chat-local-root.crt` to the phone using a trusted method such as USB, then install it from Android Settings under Security / Encryption & credentials / Install a certificate / CA certificate (the exact labels vary by device). Only install this certificate if you trust this SA Chat host: it authorizes this host's local CA to issue certificates trusted by the phone. Then open the HTTPS address and sign in. Do not download the certificate through the plain HTTP app link.

The LAN IP is configurable with `SA_CHAT_LAN_IP` in `.env`; restart Caddy after changing it. Keep the `caddy_data` Docker volume, because it contains the CA private key and issued certificates. If you delete that volume, Caddy creates a different CA and the phone must install the new root certificate. The local CA is for private LAN testing; use a publicly trusted certificate and a stable domain for an internet deployment.

For direct frontend development, install Node.js 22+ and pnpm 11, then run `pnpm install` and `pnpm dev`. Vite proxies Matrix requests to the local homeserver on port 8008. The homeserver API is proxied by Nginx in the container deployment. The Synapse database and media store use persistent Docker volumes.

## What works

- Matrix username/password sign-in and token-gated account creation. Matrix user IDs, not email addresses, identify people.
- Exact Matrix ID search, private direct-room invitations, invitation acceptance, and Matrix sync for live message delivery.
- Encrypted direct-room creation. The app checks that the Matrix encryption state exists before enabling sends and rejects sending in unencrypted rooms.
- Text and emoji messages, plus browser-encrypted images, videos, PDFs, text, JSON, and other files up to 100 MB. Encrypted files are uploaded without a filename; the filename and attachment key are inside the encrypted room event.
- Device crypto state in browser IndexedDB, session tokens in `sessionStorage`, reverse-proxy security headers, and PostgreSQL-backed Synapse state.

## Security and production status

Matrix E2EE is now integrated, but SA Chat is not ready for sensitive production use yet. Device fingerprint verification and cross-signing onboarding, recovery-key/secret-storage UX, verified-device policy, account recovery, abuse protections, security review, and an independent application audit still need to be completed. The UI warns users to verify contacts, but does not yet implement that verification interaction. Until then, message contents and attachment bytes are encrypted, but users cannot confirm that a device belongs to the person they intended to reach.

The homeserver still sees account IDs, room membership, delivery times, event sizes, and network metadata. Synapse media retention, encrypted database/media backups, key recovery, rate-limit tuning, monitoring, and incident procedures must be configured for deployment. Use HTTPS and a stable Matrix server name. Set `MATRIX_SERVER_NAME` and `MATRIX_PUBLIC_BASEURL` before the first production startup; do not change the server name after user data exists. The sample `localhost` homeserver is for local development only.

The custom FastAPI relay (`MESSAGING_ENABLED=false`) remains disabled. Existing FastAPI accounts and opaque legacy envelopes are separate from Matrix accounts and are not migrated; there is currently no seeded demo data. Matrix is the source of truth for chat identities, rooms, and messages.

## Deployment

The requested React + TypeScript, Tailwind, FastAPI, PostgreSQL, Redis, JWT, and local-first file stack remains available. Synapse adds the Matrix E2EE protocol and delivery layer. Production deployment needs persistent Synapse PostgreSQL and media storage, a stable homeserver name, HTTPS/reverse proxying, backups, and operational monitoring. The original Render + Cloudflare deployment sketch needs review because the homeserver and its media store require persistent storage; deploy Synapse to an environment that supports it or use an S3-compatible Synapse media provider before production.
