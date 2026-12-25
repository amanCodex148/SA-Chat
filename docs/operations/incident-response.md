# SA Chat Incident Response, Security & Rollback Procedures

## 1. Incident Response Checklist

1. **Triage & Containment**:
   - Check container health: `docker compose -f docker-compose.yml -f docker-compose.prod.yml ps`
   - Check internal API readiness: `docker compose exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health/ready').read().decode())"`
   - Check logs (never log plaintext or secrets): `docker compose logs --tail=200 api synapse caddy redis postgres`
2. **Preserve Evidence & Data**:
   - **Never run `docker compose down -v`**.
   - Take a point-in-time backup before any destructive remediation (`ops\scripts\backup-sachat.ps1`).
3. **Mitigate & Recover**:
   - Apply the relevant security or rollback procedure below.
4. **Post-Incident**:
   - Record timeline, root cause, affected components, and add a regression test before closing.

## 2. Security Incident Procedure

### A. Suspected JWT Secret or Backend Session Compromise
1. Generate a new `JWT_SECRET` (`>= 32` random bytes) directly on the host `.env`.
2. Restart `api`: `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --no-deps api`.
   - All existing FastAPI access and refresh tokens become invalid immediately.
3. If a single user account is compromised, revoke all sessions via `POST /api/v1/auth/logout-all` or mark `refresh_sessions.revoked = true` and increment `users.token_version` for that user.

### B. Suspected Matrix Device or Account Compromise
1. Revoke the untrusted Matrix device from a trusted device (UIA password-protected) or via Synapse admin API.
2. Verify remaining devices via SAS / cross-signing.
3. **Do not** regenerate cross-signing keys unless the master/self-signing keys themselves are compromised; if rotated, re-verify all active devices and re-establish Secret Storage + key backup.

### C. Suspected Secret Leak in Repository
1. Immediately rotate the exposed credential on the host/provider (never leave compromised secrets active).
2. Audit access logs for unauthorized use.
3. Coordinate any history rewrite explicitly with maintainers (never force-push `main` unannounced).

## 3. Rollback Procedure

### Application Rollback (No Schema Change)
1. Check out the previous known-good tag/commit on the deployment host.
2. Rebuild and restart `api` and `web`:
   ```powershell
   docker compose -f docker-compose.yml -f docker-compose.prod.yml build api web
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --no-deps api web
   ```

### Database Schema Rollback
1. Stop `api` and `web`: `docker compose -f docker-compose.yml -f docker-compose.prod.yml stop api web`.
2. Either run explicit downgrade (`docker compose run --rm --entrypoint alembic migrate downgrade -1`) if the migration is reversible, **or** restore the pre-migration `.dump` via `pg_restore` per [backup-and-disaster-recovery.md](./backup-and-disaster-recovery.md).
3. Verify `alembic current` matches the target application version before starting `api`.
