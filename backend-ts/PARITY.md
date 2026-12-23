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
- Contest API routes are registered as Elysia routes with path params. Request bodies, query parameters, and path parameters use Elysia TypeBox schemas.
- Remaining contest API surface used by the frontend: song pool, draw, banlist, guess votes/comments/author guesses, archive listing and zip downloads, submissions and upload intents, swap, preview manifests and signed local assets, webhooks, SSE, admin users/phases/reset/metrics/song-pool/guess/submissions
- Domain events recorded on watched contest, guess, swap, and submission-job writes
- Submission worker, webhook worker, and supervisor loops
- `manage` set-owner, storage-check, preview-check, worker-check, worker-recover, migrate-extracted-charts
- Banlist workbook seed during prepare
- Bundled asset sync, including background WebP conversion and cover thumbnails
- Local and R2 object storage adapters, signed preview tokens, ZIP downloads
- maidata normalization, audio duration via `music-metadata`, 7z/zip/rar extraction through the official `7z` CLI
- OpenAPI export from the Bun Elysia route inventory, using the contest API operation schemas so `frontend` `check:api` no longer needs Python
- FastAPI-style 422 payloads for missing JSON fields, including `type=missing`, `loc=["body", field]`, and `msg="Field required"`. Shared error handling converts Elysia validation and parse errors into that shape.
- gzip level 5 for JSON responses of at least 512 bytes when the client sends `Accept-Encoding: gzip`
- Docker Compose API/workers/frontend build on Bun; Compose stays on SQLite
- Frontend install, `check:api`, lint, unit tests, build, precompress, and Playwright smoke succeed under Bun 1.5.0
- Playwright smoke boots the Bun API through `scripts/e2e_server.sh`
- Frontend static assets are served with browser-executable MIME types

## Live Python/Bun comparison

Independent freshly prepared SQLite databases were compared over HTTP:

- Equal JSON: `/health`, `/api/v1/events/current`, guess charts, archive editions, rule/background/banlist assets, song pool, draw results, submissions, submission targets, swap, admin stats, admin song pool, admin guess charts, guess stats, guess stats details, import issues, admin draw results/stats, admin submissions pagination, vote quota, designer guesses
- Register with only `user_code` returns the same 422 `qq_id`/`password` missing-field list as FastAPI
- Short `user_code`, invalid chart ids, and vote `chart_id` strings return the same 422 messages as FastAPI
- Bootstrap gzip is enabled on both servers
- Admin parse-submissions on an empty contest returns the same `{message, scanned, created, updated, deleted, issues}` payload
- Local Compose serves the frontend, proxies `/health` and `/api/v1/events/current`, and returns the FastAPI missing-field 422 for an incomplete register body

## Remaining differences before cutover

- Production systemd, nginx, R2, and the live database still start and serve the Python backend
- User `roles` arrays can appear in a different order than SQLAlchemy's relationship order; membership is the same
- Banlist `published_at`/`created_at` values differ across independently prepared databases; both now use naive ISO timestamps
- Deprecated multipart submission upload/replace routes are not implemented on Bun; current clients use upload intents
- OpenAPI operation schemas still come from the contest API catalog; path membership is generated from the Bun Elysia route inventory
- Python pytest remains the production backend suite; Bun tests cover auth, migrations, passwords, simai, chart migration, OpenAPI export, and a remaining-route smoke
- Webhook cover snapshots are written when a local guess-cover file exists; charts without a stored cover still publish `cover: null`
- Unknown `/api/v1/...` paths return HTTP 404 on Bun. The current Python process returns HTTP 200 with `{"detail":"Not found"}`. Bun keeps the FastAPI-style 404 used by the auth tests.
- Invalid JSON returns 422 `JSON decode error` on both servers. Python sets `loc` to `["body", <offset>]`; Bun sets `loc` to `["body"]` because Elysia's parse error does not include the FastAPI offset.

## Handwritten pieces Elysia does not replace

- `$bcrypt-sha256$` password verification stays custom. Elysia has no equivalent for the existing Passlib hashes.
- Session cookie issue/parse stays custom so `zppz_session` keeps the Python `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Max-Age` attributes, plus the Bearer fallback.
- CORS and the apex redirect stay in `onRequest`. Core Elysia does not ship the Python CORSMiddleware contract, and `@elysiajs/cors` is not part of this tree.
- Static file serving stays custom so cache headers, MIME types, gzip skipping, and the SPA fallback match the current frontend hosting behavior. `@elysiajs/static` is not used.
- Response gzip stays custom so JSON bodies of at least 512 bytes use level 5, matching the current Python responses.
- Comma-separated download `ids` stay in `parseCsvIds`. That query format is contest-specific, not a TypeBox scalar.
- Raw upload `PUT` bodies are read as bytes after the intent path param is validated. The size check against the declared intent is business logic.
- Business checks after schema validation stay in the handlers: identity enums, confirmation phrases, banlist workbook rules, upload size mismatch, and phase gates.

## Behavior notes

- New password hashes use Bun Argon2id (`m=65536,t=2,p=1`). Python pwdlib can verify them.
- `$bcrypt-sha256$` is never passed to `Bun.password.verify`.
- Empty databases receive today's full schema in `0001_initial.sql`, matching current Alembic `create_all`. Older Alembic databases still need the incremental SQL files.
- Alembic revision `0006_event_phases_swaps` matches the SQL filename; the version file name is longer than the revision id.
- Song create and update treat omitted `song_type` as `"A"`, matching FastAPI `SongCreate`.
