# Bun backend parity status (pre-cutover)

Production still runs the Python backend. This file lists what the Bun tree
already matches and what remains before a runtime switch.

## Implemented

- SQLite connection pragmas (`foreign_keys`, `busy_timeout`, WAL)
- SQL migrations with `schema_migrations`, Alembic-head baseline, empty-db current schema
- Password dispatch: `$bcrypt-sha256$` compatibility only, Argon2id via `Bun.password`, legacy upgrade on login
- Session cookie `zppz_session`, SHA-256 token hash, Bearer fallback
- Auth register/login/logout/me/profile/change-password and in-memory rate limits
- `/health`, apex redirect hook, SPA fallback, static cache headers
- Bootstrap, current event, phase schedule, guess availability, backgrounds listing
- Admin stats and user listing
- Own song-pool listing and own draw results
- UTC sqlite text and Pydantic-style JSON helpers
- casefold mapping table

## Explicit gaps

- Remaining ~140 API routes, including submissions, uploads, 7z extraction, downloads, preview, banlist import/search, swap, guess votes/comments, archive, webhooks, SSE
- Domain-event coverage for every watched table write
- Submission worker, webhook worker, and supervisor loops
- `manage` checks other than a partial `set-owner`
- Banlist workbook seed during prepare
- Bundled asset sync (background WebP conversion)
- R2 / local object storage, signed preview tokens, ZIP downloads
- maidata normalization, audio duration, thumbnails
- OpenAPI export compatible with `frontend/scripts/generate-api.mjs`
- FastAPI 422 message text parity
- GZip middleware parity
- Docker images still build the Python backend; Compose stays on Python because the Bun API is incomplete
- Frontend CI still uses Node until Playwright and `check:api` are compared under Bun
- Production systemd, nginx, R2, and the live database are unchanged

## Behavior notes

- New password hashes use Bun Argon2id (`m=65536,t=2,p=1`). Python pwdlib can verify them.
- `$bcrypt-sha256$` is never passed to `Bun.password.verify`.
- Empty databases receive today's full schema in `0001_initial.sql`, matching current Alembic `create_all`. Older Alembic databases still need the incremental SQL files.
