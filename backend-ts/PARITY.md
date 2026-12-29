# Bun backend parity status (pre-cutover)

Production still runs the Python backend. This file lists functional behavior
the Bun tree already covers and what remains before a runtime switch.

As of 2026-12-24, exact external parity with Python is not required. Cookie
attribute order or casing, Vary token order, ETag string format, `server:
uvicorn`, inner JSZip version fields, gzip compressed length, and whether
`Vary` includes `Accept-Encoding` when a body is not compressed are cosmetic
and do not need to match Python. Framework and library built-ins are preferred
over handwritten copies of those strings.

## Implemented

- SQLite connection pragmas (`foreign_keys`, `busy_timeout`, WAL)
- SQL migrations with `schema_migrations`, Alembic-head baseline, empty-db current schema
- Historical Alembic databases can be upgraded by the SQL files, including a live upgrade from Alembic `0008_split_love_vote_quota` to `0021_domain_events`
- Password dispatch: `$bcrypt-sha256$` compatibility only, ordinary `$2a$`/`$2b$`/`$2y$` bcrypt via `Bun.password.verify`, Argon2id via `Bun.password`, legacy upgrade on login
- Session cookie `zppz_session` is written through Elysia's cookie jar: name, session value, lifetime, `HttpOnly`, `Path=/`, `SameSite=lax`, and `Secure` when configured. Logout clears the cookie with `Max-Age=0`. Request parsing still accepts the same cookie and the Bearer fallback.
- Download confirmation cookies are also written through Elysia's cookie jar: `zppz_download_<token>=1`, `Max-Age=300`, `Path=/`, `SameSite=lax`, and `Secure` when configured.
- Wrong methods on known paths return HTTP 405 with `{"detail":"Method Not Allowed"}` and an `Allow` header. `/assets/*` allows `GET, HEAD`.
- Admin reset follows Python's deletion order with foreign keys left on, clears contest data, and returns the Python reset payload plus the logout cookie.
- Auth register/login/logout/me/profile/change-password and in-memory rate limits
- `/health`, apex redirect hook, SPA fallback, static cache headers
- Bootstrap, current event, phase schedule, guess availability, backgrounds listing
- Contest API routes are registered as Elysia routes with path params. Request bodies, query parameters, and path parameters use Elysia TypeBox schemas.
- Remaining contest API surface used by the frontend: song pool, draw, banlist, guess votes/comments/author guesses, archive listing and zip downloads, submissions and upload intents, swap, preview manifests and signed local assets, webhooks, SSE, admin users/phases/reset/metrics/song-pool/guess/submissions
- Deprecated multipart `POST /api/v1/submissions`, `POST /api/v1/submissions/{id}/replace`, and `POST /api/v1/admin/submissions/{id}/replace` are served, matching the routes Python still exposes
- Domain events use the Python outbox topics and payloads (`sources` or `jobs`). Song-pool writes do not emit `contest.updated`, matching SQLAlchemy's watch list. Open SSE streams share one `domain_events` poller while keeping each connection's cursor, visibility filter, keepalive cadence, and session check unchanged.
- Shared upload, download-confirmation, confirmation-phrase, track, and identity constants live in `shared/contracts.ts` and are imported by both the frontend and the Bun backend.
- Submission worker, webhook worker, and supervisor loops
- `manage` set-owner, storage-check, preview-check, worker-check, worker-recover, migrate-extracted-charts
- `prepare` seeds the Ban list and fills in missing guess chart metadata. It leaves a Ban list imported by an administrator in place, stops the deployment if the bundled workbook cannot be imported, and drains queued storage deletions. Both backends parse the bundled workbook to the same 168 entries.
- Saving the phase schedule rejects duplicate, inverted and overlapping windows with 422, keeps phase row ids, and moves the window of an open swap round in the same transaction. Editing the event while submissions are open checks that the song pool is complete.
- The global draw requires a complete song pool, repairs a partial allocation and keeps the replaced rows, and runs once registration has closed even when the schedule has no guess phase. A redraw is refused after the first submission. Stage2 rolls refuse a closed window, and returned songs are not treated as a missing allocation.
- Unexpected errors are logged with their stack. With `SENTRY_DSN` set, the server and both workers report through `@sentry/bun`, which is loaded only then. Slow requests and `contest_signals` are logged, and `/api/v1/admin/metrics` uses the names in the main README.
- Bundled asset sync, including background WebP conversion and cover thumbnails. Thumbnails use `sharp` with Pillow's pixel-limit acceptance boundary (allowing up to twice `MAX_IMAGE_PIXELS` for thumbnails, rejecting larger images). CMYK color matching against Pillow is intentionally not maintained. Cover upload still rejects an image above `MAX_IMAGE_PIXELS`.
- Guess and archive chart downloads, including public versus original ZIP contents and Python download names
- Local and R2 object storage adapters, signed preview tokens, and chart and batch ZIP downloads written from disk through `@zip.js/zip.js`
- Song-pool CSV import/export uses ExcelJS and matches Python `csv.DictReader` / `csv.writer`, including quoted commas, BOM, and CRLF
- maidata normalization, including Python's `utf-8-sig`, `utf-8`, `shift_jis`, and `gbk` decode order and the same accepted Shift_JIS and GBK byte sequences, audio duration via `music-metadata`, and MP3 acceptance via `jamp3` frame and Xing/Info checks that follow mutagen's sync rules, 7z/zip/rar extraction through the official `7z` CLI
- JSON API responses, including 422 errors, use `Content-Type: application/json`. Static asset Content-Type values are unchanged.
- OpenAPI is generated from the Bun/Elysia routes. Route discovery builds only the route modules (never the full app, config validation, or database), and paths, path/query parameters, and request bodies come from the Elysia route declarations. Response metadata and component schemas live in `backend-ts/src/openapi/`. `/api/v1/openapi.json` serves this Bun-generated document, while `/openapi.json` falls through to the frontend like Python does; `frontend check:api` exports and validates the Bun-generated document. The old `openapi.snapshot.json` was removed.
- 422 validation payloads keep the `{ detail: [{ msg }] }` shape the frontend reads. Invalid JSON returns a 422 `detail` message; Python-only `type`/`loc`/`input`/`ctx` fields and the CPython offset parser were removed.
- Protected routes use Elysia `transform` guards to check authentication and roles before path/query/body validation, so unauthenticated callers get 401 and under-privileged callers get 403 before validation. Authenticated validation failures return 422 `{ detail: [{ msg }] }`.
- `GET` and `HEAD` for the `/assets/` directory return 404 `{"detail":"Not Found"}` like Starlette StaticFiles; only regular files under the assets root are served.
- Public guess-chart lists and details include `can_preview` (computed from preview availability and `source_submission_id`; `false` when previews are disabled), and admin guess-chart payloads include `can_preview` and `love_vote_bucket_auto`.
- Admin submission `limit`/`offset` use the same bounds and 422 messages
- Unknown `/api/...` GET paths return HTTP 404 with `{"detail":"Not found"}`. Other methods on unknown paths return 405.
- User `roles` arrays follow `roles.id`, matching SQLAlchemy's relationship order
- New submissions default `review_status` to `approved`
- gzip for JSON responses of at least 512 bytes when the client sends `Accept-Encoding: gzip`
- Docker Compose API/workers/frontend build on Bun; Compose stays on SQLite
- Frontend install, `check:api`, lint, unit tests, build, precompress, and Playwright smoke succeed under Bun 1.5.0
- Playwright smoke boots the Bun API through `scripts/e2e_server.sh`
- Frontend static assets use the expected `Content-Type` values, including `.wasm` / `.json` / `.ico`.
- The deploy workflow passes the `BACKEND_RUNTIME` Actions variable (`python` or `bun`, default `python`) to `scripts/deploy_remote.sh`. In Bun mode the script installs the pinned Bun with a checksum, installs `backend-ts` dependencies from the lockfile, writes Bun web and worker units, and checks the Bun worker processes. When the deployment installs or replaces a Bun release, a failure restores both units. Otherwise Python deployments run the same privileged commands and write the same units as before Bun support; `tests/deploy.test.ts` compares them.
- The server and the worker supervisor stop cleanly on SIGTERM. Running requests get up to 10 s and workers up to 25 s.
- `domain_events` keeps the newest 2,000 rows. The submission worker prunes it every minute; Python prunes it from open event streams.
- Event streams end when the client disconnects, the session expires or the account is deactivated.

## Live Python/Bun comparison

`scripts/compare_backends.py` reruns the local comparison. It prepares a fresh
SQLite database, copies it, and compares Python with Bun. `--self-check`
compares two Python instances. `--media-only` compares audio duration and
maidata formatting on local fixtures. `--thumbnails-only` compares cover
thumbnails, including CMYK JPEG and the pixel limit. The production database
is not copied.

A rerun on this tree matched Python for the HTTP write sequence, the database
snapshot, CBR/VBR MP3, Vorbis and Opus Ogg, truncated and damaged audio, and
the maidata cases in that script, including GBK and Shift_JIS.

Fresh copies of one locally prepared SQLite database were compared over HTTP.
The production database was not copied.

Matched checks:

- `/health`, `/api/v1/events/current`, `/api/v1/bootstrap`
- Unknown `/api/v1/does-not-exist` status, body, and `Content-Type: application/json`
- Damaged `track.mp3` uploads return HTTP 422 with `track.mp3 音频损坏或无法解析`. A valid CBR fixture stores `track_duration_seconds` `7.340408163265306`.
- Invalid JSON 422 `detail` message
- Admin pagination `limit=0` 422 body
- Song create, song pool (`submitter`), and admin CSV export bytes
- Deprecated multipart upload status and `file_name` / `track` / `review_status`
- Submission download ZIP member names and order
- Preview manifest status and keys

Database side effects after the same write sequence:

- users, songs, submissions, domain events, and processing-job rows matched
- Deprecated multipart upload left no processing-job row on either server
- Domain events were `contest.updated` twice for the phase changes and `guess.state` for the new chart

Local rollback rehearsal on a separate copy, Python → Bun → Python:

- Existing session cookie stayed valid across both switches
- Bun accepted the old `$bcrypt-sha256$` admin hash and upgraded it to Argon2id
- After rollback, Python accepted the Bun-upgraded hash and the player password
- Preview manifest, preview asset, and submission download returned 200 on every step
- Download members stayed `nested/bg.png`, `nested/maidata.txt`, `nested/track.mp3`

Resident memory after startup, before the write sequence:

| Process | RSS KB |
| --- | ---: |
| Python API | 115332 |
| Python submission worker | 96652 |
| Python webhook worker | 89984 |
| Bun API | 89852 |
| Bun submission worker | 79808 |
| Bun webhook worker | 60168 |

Earlier independent-database reads also matched guess charts, archive editions, rule/background/banlist assets, submissions, swap, admin stats, and FastAPI missing-field 422 payloads.

## Local stability observation

`scripts/stability_observe.py --seconds 60 --submissions 6` prepares a throwaway
local database and observes, against 127.0.0.1 only, a long-lived SSE stream,
consecutive submission jobs handled by the Bun worker, and a supervised worker
killed with SIGKILL followed by a relaunch (the deployment units use systemd
`Restart=always` with `RestartSec=5`). It never reads the production database or
talks to R2.

## Remaining differences before cutover

- `BACKEND_RUNTIME=bun` was rehearsed only with stand-ins for sudo and systemd, not on a real host.
- Webhook fingerprints, signatures and cover URLs equal the ones Python creates, so switching runtimes does not announce charts again. Callback checks are stricter than Python: carrier-grade NAT addresses (`100.64.0.0/10`) are refused too.
- Bun sends batch ZIPs with chunked encoding because it drops `Content-Length` for JavaScript streams. The size is still in the download metadata. Single chart ZIPs keep their length.
- Production systemd, nginx, R2, and the live database still start and serve the Python backend. Merging this branch does not change that path.
- Protected routes use `transform` auth/role guards so 401/403 win over path, query, and body validation.
- Banlist `published_at`/`created_at` values differ across independently prepared databases; both use naive ISO timestamps.
- Response models are declared in the Bun OpenAPI schema/operation metadata modules instead of Elysia response validators, so handler responses are not double-validated at runtime. Request bodies, path parameters, and query parameters come directly from each route's Elysia TypeBox schemas.
- Python pytest remains the production backend suite. Bun tests cover auth, migrations, passwords, simai, chart migration, OpenAPI export, upload intents, the submission worker, the global draw, Stage2 swaps, zip/7z/rar safety checks, previews and downloads against a fake R2 store, server startup, route smoke, SSE shared polling, and the parity contracts above. They are not a line-by-line port of every pytest case named in the migration plan.
- Webhook publication snapshots the first stored guess cover. Charts without a stored cover still publish `cover: null`.

Cosmetic differences are intentionally not maintained: Python cookie attribute order, Vary token order, Starlette ETag formatting, Content-Disposition quoting details, multi-range `multipart/byteranges` layout, gzip level/threshold tuning, Python zip timestamps and external attributes, CMYK Pillow color matching, and FastAPI 422 `type`/`loc`/`input`/`ctx` fields were removed. The framework/library implementation is used instead.

## Handwritten pieces Elysia does not replace

- `$bcrypt-sha256$` password verification stays custom. `Bun.password` does not verify Passlib's bcrypt-sha256 hashes. Ordinary bcrypt is verified with `Bun.password` only after that prefix check.
- Session cookie reads stay in `extractToken` so the Bearer fallback remains available when the cookie is absent. Cookie writes use Elysia's cookie jar.
- A parent `.env` is loaded with `process.loadEnvFile` when the process starts from `backend-ts` and the working directory has no `.env`. Bun loads only the working-directory file.
- CORS, the apex redirect, and gzip stay small `onRequest`/`onAfterHandle` hooks because the app needs configured origins with credentials, streaming passthrough, and a gzip pass-through cache header; the preflight uses standard 204/403 responses.
- Static file serving stays custom so cache headers, gzip skipping, and the SPA fallback match the current frontend hosting behavior. `@elysiajs/static` is not used.
- Comma-separated download `ids` stay in `parseCsvIds`. That query format is contest-specific, not a TypeBox scalar.
- Raw upload `PUT` bodies are streamed to disk after the intent is validated. The size check against the declared intent is business logic.
- Business checks after schema validation stay in the handlers: identity enums, confirmation phrases, banlist workbook rules, upload size mismatch, and phase gates.
- Validation error conversion stays small and emits `{ detail: [{ msg }] }`, the shape the frontend reads.
- Python `casefold`, SQLite timestamp text, the SQL migration runner, shared sliding-window rate limits, and the SSE protocol stay custom because they preserve existing behavior.

## Behavior notes

- New password hashes use Bun Argon2id (`m=65536,t=2,p=1`). Python pwdlib can verify them.
- `$bcrypt-sha256$` is never passed to `Bun.password.verify`.
- Empty databases receive today's full schema in `0001_initial.sql`, matching current Alembic `create_all`. Older Alembic databases still need the incremental SQL files.
- Alembic revision `0006_event_phases_swaps` matches the SQL filename; the version file name is longer than the revision id.
- Song create and update treat omitted `song_type` as `"A"`, matching FastAPI `SongCreate`.
- Stored SQLite timestamps keep their microsecond text when read back. New `created_at` and session-expiry writes use Bun `Temporal` microseconds, matching Python's six-digit text.
- Deprecated multipart routes and legacy 410 swap routes stay in the Bun routes and OpenAPI because the Python backend still exposes them and old clients may still call them during dual-run/rollback.
- Chart ZIPs use `@zip.js/zip.js` (the `jszip` dependency and test-only ZIP builder were removed). Stored media and deflated `maidata.txt` keep member order; metadata attributes are library defaults.
- Guess single downloads return the public package and archive single downloads return the original nested package. Batch inner names use `{id}_{title}_{level}_{自选|非自选}_{file}`. Download metadata includes `file_name`, `file_size`, and `files: []`. Locally extracted submission metadata reports the generated original ZIP size.
- File downloads set `Content-Disposition` with an ASCII fallback and `filename*`, guessed `Content-Type`, `accept-ranges`, `last-modified`, and a strong stable `etag`. Single byte ranges stream the request range without buffering the whole file and support 400/416 errors; multiple ranges are served as the full 200 response. Batch ZIPs are streaming responses and ignore `Range`.
- Ordinary and error responses with a configured Origin send CORS allow headers and `Vary: Origin`; disallowed origins receive no allow headers. Allowed preflights return 204, disallowed preflights return 403.
- A missing frontend asset such as `/assets/does-not-exist.js` returns HTTP 404 with `{"detail":"Not Found"}`.
- Preview manifest requests create a `processing` bundle and finish in the background. With `PREVIEW_ENABLED=false`, the first response is `processing` / `预览素材准备中`, then `failed` / `预览素材生成失败，请重新生成`. The stored `error_code` is `preview_build_failed`.
- Preview `source_version` is the first 16 hex characters of SHA-256 over the stored chart path. The frontend uses that value only as a preview reload key. Two servers produce the same version for the same stored path; independently stored charts can differ because the paths differ.
- `server: uvicorn` is omitted. It identifies the Python process and is unused by the same-origin SPA and uncached nginx `/api/` proxy.
