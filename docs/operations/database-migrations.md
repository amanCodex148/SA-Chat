# SA Chat Database Migration & Recovery Procedure

## Architecture

- Schema migrations are managed by Alembic (`backend/migrations/`, configured in `backend/alembic.ini`).
- Migrations run in a dedicated one-shot `migrate` service (`alembic upgrade head`) **before** `api` starts accepting traffic (`depends_on.migrate.condition: service_completed_successfully`).
- `api` containers do **not** run `alembic upgrade head` in `backend/entrypoint.sh`, preventing multi-replica DDL races during horizontal scaling.
- If `migrate` fails (non-zero exit), Compose blocks `api` startup rather than serving traffic against an incompatible schema.

## Standard Production Upgrade Workflow

1. **Take a pre-migration PostgreSQL backup** (never skip in production):
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T postgres \
     pg_dump -U sa_chat -d sa_chat -Fc > "sa_chat_pre_migrate_$(date -u +%Y%m%dT%H%M%SZ).dump"
   ```
2. **Run the dedicated migration job before starting/updating `api`**:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm migrate
   ```
3. **Verify migration head**:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm --entrypoint alembic migrate current
   ```
4. **Roll out `api` and dependent services**:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --no-deps api web caddy
   ```

## Rollback & Recovery Procedure

> **Policy:** Never run automatic `alembic downgrade` or destructive schema drops during automated startup. All rollbacks are explicit, operator-initiated actions.

### Case A — Migration failed before completing
- `migrate` runs each Alembic revision inside a transaction (`migrations/env.py` uses `context.begin_transaction()`).
- Inspect logs (`docker compose logs migrate`) and database version (`alembic current`).
- Fix the underlying cause or restore from the pre-migration `pg_dump` before retrying.

### Case B — Application regression after migration succeeded
1. Stop `api` replicas so no writers remain active against the schema:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml stop api
   ```
2. If the migration is cleanly reversible and no irreversible data backfill occurred, run an explicit one-step downgrade:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm --entrypoint alembic migrate downgrade -1
   ```
3. If data loss or schema incompatibility would result from `downgrade`, restore the pre-migration backup into a clean database via `pg_restore` instead of downgrading in place.
4. Deploy the previous `api` image and verify `/health` returns `200 OK` (`{"status":"ok","service":"sa-chat-api"}`).
