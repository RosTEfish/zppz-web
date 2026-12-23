# Bun backend parity status (pre-cutover)

Production still runs the Python backend. This file lists what the Bun tree
already matches and what remains before a runtime switch.

## Implemented

- SQLite connection pragmas (`foreign_keys`, `busy_timeout`, WAL)
- SQL migrations with `schema_migrations`, Alembic-head baseline, empty-db current schema
- Historical Alembic databases can be upgraded by the SQL files, including a live upgrade from Alembic `0008_split_love_vote_quota` to `0021_domain_events`
- Password dispatch: `$bcrypt-sha256$` compatibility only, Argon2id via `Bun.password`, legacy upgrade on login
- Session cookie `zppz_session`, SHA-256 token hash, Bearer fallback
- Auth register/login/logout/me/profile/change-password and in-memory rate limits
- `/health`, apex redirect hook, SPA fallback, static cache headers
- Bootstrap, current event, phase schedule, guess availability, backgrounds listing
- Remaining contest API surface used by the frontend: song pool, draw, banlist, guess votes/comments/author guesses, archive listing and zip downloads, submissions and upload intents, swap, preview manifests and signed local assets, webhooks, SSE, admin users/phases/reset/metrics/song-pool/guess/submissions
- Domain events recorded on watched contest, guess, swap, and submission-job writes
- Submission worker, webhook worker, and supervisor loops
- `manage` set-owner, storage-check, preview-check, worker-check, worker-recover
- Banlist workbook seed during prepare
- Bundled asset sync, including background WebP conversion and cover thumbnails
- Local and R2 object storage adapters, signed preview tokens, ZIP downloads
- maidata normalization, audio duration via `music-metadata`, 7z/zip/rar extraction through the official `7z` CLI
- OpenAPI export from the committed FastAPI snapshot so `frontend` `check:api` no longer needs Python
- FastAPI-style 422 payloads for missing JSON fields, including `type=missing`, `loc=["body", field]`, and `msg="Field required"`
- gzip level 5 for JSON responses of at least 512 bytes when the client sends `Accept-Encoding: gzip`
- Docker Compose API/workers/frontend build on Bun; Compose stays on SQLite
- Frontend install, `check:api`, lint, unit tests, build, precompress, and Playwright smoke succeed under Bun 1.5.0

## Live Python/Bun comparison

Independent freshly prepared SQLite databases were compared over HTTP:

- Equal JSON: `/health`, `/api/v1/events/current`, guess charts, archive editions, rule/background/banlist assets, song pool, draw results, submissions, submission targets, swap, admin stats, admin song pool, admin guess charts, guess stats, guess stats details, import issues, admin draw results/stats, admin submissions pagination, vote quota, designer guesses
- Register with only `user_code` now returns the same 422 `qq_id`/`password` missing-field list as FastAPI
- Bootstrap gzip is enabled on both servers
- Admin parse-submissions on an empty contest returns the same `{message, scanned, created, updated, deleted, issues}` payload

## Remaining differences before cutover

- Production systemd, nginx, R2, and the live database still start and serve the Python backend
- Playwright smoke still boots the Python API through `scripts/e2e_server.sh`, matching the production runtime
- OpenAPI is exported from the committed FastAPI snapshot, not generated from Elysia route metadata
- User `roles` arrays can appear in a different order than SQLAlchemy's relationship order; membership is the same
- Banlist `published_at`/`created_at` values differ across independently prepared databases; both now use naive ISO timestamps
- Deprecated multipart submission upload/replace routes are not the frontend path; current clients use upload intents
- `manage migrate-extracted-charts` is not ported
- Docker images were updated but this environment has no Docker daemon, so Compose was not started here
- Python pytest remains the production backend suite; Bun tests cover auth, migrations, passwords, simai, and a remaining-route smoke
- Webhook cover snapshots are written when a local guess-cover file exists; charts without a stored cover still publish `cover: null`

## Behavior notes

- New password hashes use Bun Argon2id (`m=65536,t=2,p=1`). Python pwdlib can verify them.
- `$bcrypt-sha256$` is never passed to `Bun.password.verify`.
- Empty databases receive today's full schema in `0001_initial.sql`, matching current Alembic `create_all`. Older Alembic databases still need the incremental SQL files.
- Alembic revision `0006_event_phases_swaps` matches the SQL filename; the version file name is longer than the revision id.
