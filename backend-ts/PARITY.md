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
- Wrong methods on known paths return HTTP 405 with `{"detail":"Method Not Allowed"}` and Starlette's `Allow` header. `/assets/*` allows `GET, HEAD`.
- Admin reset follows Python's deletion order with foreign keys left on, clears contest data, and returns the Python reset payload plus the logout cookie.
- Auth register/login/logout/me/profile/change-password and in-memory rate limits
- `/health`, apex redirect hook, SPA fallback, static cache headers
- Bootstrap, current event, phase schedule, guess availability, backgrounds listing
- Contest API routes are registered as Elysia routes with path params. Request bodies, query parameters, and path parameters use Elysia TypeBox schemas.
- Remaining contest API surface used by the frontend: song pool, draw, banlist, guess votes/comments/author guesses, archive listing and zip downloads, submissions and upload intents, swap, preview manifests and signed local assets, webhooks, SSE, admin users/phases/reset/metrics/song-pool/guess/submissions
- Deprecated multipart `POST /api/v1/submissions`, `POST /api/v1/submissions/{id}/replace`, and `POST /api/v1/admin/submissions/{id}/replace` are served, matching the routes Python still exposes
- Domain events use the Python outbox topics and payloads (`sources` or `jobs`). Song-pool writes do not emit `contest.updated`, matching SQLAlchemy's watch list.
- Submission worker, webhook worker, and supervisor loops
- `manage` set-owner, storage-check, preview-check, worker-check, worker-recover, migrate-extracted-charts
- `prepare` seeds the Ban list and fills in missing guess chart metadata. It leaves a Ban list imported by an administrator in place, stops the deployment if the bundled workbook cannot be imported, and drains queued storage deletions. Both backends parse the bundled workbook to the same 168 entries.
- Saving the phase schedule rejects duplicate, inverted and overlapping windows with 422, keeps phase row ids, and moves the window of an open swap round in the same transaction. Editing the event while submissions are open checks that the song pool is complete.
- The global draw requires a complete song pool, repairs a partial allocation and keeps the replaced rows, and runs once registration has closed even when the schedule has no guess phase. A redraw is refused after the first submission. Stage2 rolls refuse a closed window, and returned songs are not treated as a missing allocation.
- Unexpected errors are logged with their stack. With `SENTRY_DSN` set, the server and both workers report through `@sentry/bun`, which is loaded only then. Slow requests and `contest_signals` are logged, and `/api/v1/admin/metrics` uses the names in the main README.
- Bundled asset sync, including background WebP conversion and cover thumbnails. CMYK JPEG covers are decoded with jpeg-js so the thumbnail colors match Pillow. Thumbnail generation allows up to twice Pillow's `MAX_IMAGE_PIXELS`, and refuses a larger image, matching `ensure_cover_thumbnail`. Cover upload still rejects an image above `MAX_IMAGE_PIXELS`.
- Guess and archive chart downloads, including public versus original ZIP contents and Python download names
- Local and R2 object storage adapters, signed preview tokens, and chart and batch ZIP downloads written from disk through `@zip.js/zip.js`
- Song-pool CSV import/export uses ExcelJS and matches Python `csv.DictReader` / `csv.writer`, including quoted commas, BOM, and CRLF
- maidata normalization, including Python's `utf-8-sig`, `utf-8`, `shift_jis`, and `gbk` decode order and the same accepted Shift_JIS and GBK byte sequences, audio duration via `music-metadata`, and MP3 acceptance via `jamp3` frame and Xing/Info checks that follow mutagen's sync rules, 7z/zip/rar extraction through the official `7z` CLI
- JSON API responses, including 422 errors, use `Content-Type: application/json`, matching Starlette. Static asset Content-Type values are unchanged.
- OpenAPI path membership comes from the Elysia route inventory. Operation schemas, including request bodies, query parameters, and response models, come from the FastAPI contest catalog so `frontend/src/api/generated.ts` stays the same as main. `/api/v1/openapi.json` serves the FastAPI catalog itself, matching Python's URL, while `/openapi.json` falls through to the frontend like Python does; the Bun export CLI keeps `frontend check:api` independent of Python.
- FastAPI-style 422 payloads for missing JSON fields, query bounds, and invalid JSON. Invalid JSON `loc` includes the decode offset, and missing body/form inputs report `input: null` like FastAPI.
- Unauthenticated requests without a body to `POST /api/v1/submissions`, `POST /api/v1/admin/reset`, and `PUT /api/v1/auth/me` check the session in Elysia's `transform` hook before body validation, returning 401 like Python. Authenticated callers still get FastAPI-style 422 payloads.
- `GET` and `HEAD` for the `/assets/` directory return 404 `{"detail":"Not Found"}` like Starlette StaticFiles; only regular files under the assets root are served.
- Public guess-chart lists and details include `can_preview` (computed from preview availability and `source_submission_id`; `false` when previews are disabled), and admin guess-chart payloads include `can_preview` and `love_vote_bucket_auto`.
- Admin submission `limit`/`offset` use the same FastAPI bounds and 422 messages
- Unknown `/api/...` GET paths return HTTP 200 with `{"detail":"Not found"}`, matching the current Python process. Other methods on those paths return 405.
- User `roles` arrays follow `roles.id`, matching SQLAlchemy's relationship order
- New submissions default `review_status` to `approved`
- gzip level 5 for JSON responses of at least 512 bytes when the client sends `Accept-Encoding: gzip`
- Docker Compose API/workers/frontend build on Bun; Compose stays on SQLite
- Frontend install, `check:api`, lint, unit tests, build, precompress, and Playwright smoke succeed under Bun 1.5.0
- Playwright smoke boots the Bun API through `scripts/e2e_server.sh`
- Frontend static assets use the same `Content-Type` values as the current Starlette responses, including charset spacing and `.wasm` / `.json` / `.ico`.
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
- Invalid JSON 422 body, including `loc: ["body", 1]`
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
- FastAPI resolves auth dependencies before validating path/query/body parameters. The three routes fixed above match, but other protected routes without an explicit Elysia `transform` auth check still validate an invalid path or query parameter before the handler's 401/403 (for example `/api/v1/submissions/abc/download` returns 422 on Bun and 401 on Python when unauthenticated).
- Banlist `published_at`/`created_at` values differ across independently prepared databases; both use naive ISO timestamps.
- OpenAPI path membership comes from the Elysia routes. The exported operation schemas are the FastAPI catalog, not TypeBox declarations on each handler. Declaring every response model on Elysia would duplicate that catalog and is unnecessary while `generated.ts` matches main.
- Python pytest remains the production backend suite. Bun tests cover auth, migrations, passwords, simai, chart migration, OpenAPI export, upload intents, the submission worker, the global draw, Stage2 swaps, zip/7z/rar safety checks, previews and downloads against a fake R2 store, server startup, remaining-route smoke, and the parity contracts above. They are not a line-by-line port of every pytest case named in the migration plan.
- Webhook publication snapshots the first stored guess cover. Charts without a stored cover still publish `cover: null`.

Cosmetic differences that no longer need matching work include Elysia cookie serialization (`Max-Age`/`Path` before `HttpOnly`, `SameSite=Lax`, unquoted logout value, epoch logout `Expires`), Vary token order, Starlette ETag formatting, omitted `server: uvicorn`, JSZip inner version fields, gzip compressed length, and Starlette adding `Accept-Encoding` to `Vary` for eligible uncompressed bodies.

## Handwritten pieces Elysia does not replace

- `$bcrypt-sha256$` password verification stays custom. `Bun.password` does not verify Passlib's bcrypt-sha256 hashes. Ordinary bcrypt is verified with `Bun.password` only after that prefix check.
- Session cookie reads stay in `extractToken` so the Bearer fallback remains available when the cookie is absent. Cookie writes use Elysia's cookie jar.
- A parent `.env` is still read when the process starts from `backend-ts` and the working directory has no `.env`. Bun loads only the working-directory file.
- CORS and the apex redirect stay in `onRequest`. `@elysiajs/cors` 1.4.3 can set origins, credentials, methods, and `maxAge`, but its preflight handler always returns 204 with an empty body, adds allow-methods and allow-headers on simple responses, answers a disallowed preflight with 204, and answers OPTIONS without Origin with 204. Starlette returns 200 `OK`, omits those simple-response CORS method headers, returns 400 `Disallowed CORS origin`, lets OPTIONS without Origin fall through to 405, sends the preflight `Vary` list, and adds `Access-Control-Allow-Credentials: true` on every response that carries an Origin, including a disallowed origin. The plugin cannot express that contract, so CORS stays configured in `onRequest` to match Starlette.
- Static file serving stays custom so cache headers, gzip skipping, and the SPA fallback match the current frontend hosting behavior. `@elysiajs/static` is not used.
- Response gzip stays custom so JSON bodies of at least 512 bytes use level 5, matching the current Python responses.
- Comma-separated download `ids` stay in `parseCsvIds`. That query format is contest-specific, not a TypeBox scalar.
- Raw upload `PUT` bodies are streamed to disk after the intent is validated. The size check against the declared intent is business logic.
- Business checks after schema validation stay in the handlers: identity enums, confirmation phrases, banlist workbook rules, upload size mismatch, and phase gates.
- FastAPI-style 422 conversion stays custom because Elysia's validation error shape is not the array the frontend reads.
- Python `casefold`, SQLite timestamp text, the SQL migration runner, auth rate limits, and the SSE protocol stay custom because they preserve existing behavior.

## Behavior notes

- New password hashes use Bun Argon2id (`m=65536,t=2,p=1`). Python pwdlib can verify them.
- `$bcrypt-sha256$` is never passed to `Bun.password.verify`.
- Empty databases receive today's full schema in `0001_initial.sql`, matching current Alembic `create_all`. Older Alembic databases still need the incremental SQL files.
- Alembic revision `0006_event_phases_swaps` matches the SQL filename; the version file name is longer than the revision id.
- Song create and update treat omitted `song_type` as `"A"`, matching FastAPI `SongCreate`.
- Stored SQLite timestamps keep their microsecond text when read back. New `created_at` and session-expiry writes use Bun `Temporal` microseconds, matching Python's six-digit text.
- Deprecated multipart routes stay in the OpenAPI export because main's FastAPI document already includes them.
- Chart ZIPs store already-compressed media and deflate text. Directory entries stay out of download archives, matching Python `zipfile`. Download archives also use local ZIP timestamps. Written members use Unix mode `0644`. Public `maidata.txt` is written the way Python `ZipFile.writestr` does, so its external attribute is `25165824`. JSZip writes those timestamps from UTC getters, so the builder passes a Date whose UTC fields are the local wall time.
- Guess single downloads return the public package and archive single downloads return the original nested package. Batch inner names use `{id}_{title}_{level}_{自选|非自选}_{file}`. Download metadata includes `file_name`, `file_size`, and `files: []`. Guess and archive batch metadata `download_url` values encode commas as `%2C`, matching Python `urlencode`. Locally extracted submission metadata reports the generated original ZIP size, matching `chart_zip_size`.
- Submission and other `FileResponse` downloads use Starlette's Content-Disposition: `attachment; filename="chart.zip"` for ASCII names, and `filename*=utf-8''...` when the name is not ASCII. Banlist downloads use the same guessed media types as Starlette, including `text/csv; charset=utf-8` for CSV. Batch ZIP downloads keep Python's streaming `filename` plus `filename*` form and ignore `Range`, matching `StreamingResponse`. File responses also send `accept-ranges`, `last-modified`, and `etag`, honor a single or multi byte range, and return Starlette's 400 and 416 range errors. The ETag is MD5 of `str(st_mtime) + "-" + str(st_size)`, including Python's float string for the nanosecond mtime. FastAPI GET routes do not accept HEAD, so those download URLs return 405 with `Allow` set from the first matching route.
- CORS follows Starlette on ordinary responses as well: every response gets `Vary: Origin`, including error responses from `onError` and when another `Vary` value such as `Cookie` or `Accept-Encoding` is already present. Gzip adds `Accept-Encoding` before CORS appends `Origin`, so a gzipped SPA response is `Accept-Encoding, Origin`. A preflight with an allowed Origin and a disallowed method still returns `Disallowed CORS method` and `Access-Control-Allow-Origin` for that Origin.
- A missing frontend asset such as `/assets/does-not-exist.js` returns HTTP 404 with `{"detail":"Not Found"}`, matching Starlette StaticFiles.
- Outer batch archives follow zipstream: stored members, a data descriptor, the UTF-8 flag only when the member name is not ASCII, and no Info-ZIP Unicode Path extra field. The in-memory `_下载报告.txt` entry uses zipstream's `writestr` external attribute `25165824`.
- Preview manifest requests create a `processing` bundle and finish in the background. With `PREVIEW_ENABLED=false`, the first response is `processing` / `预览素材准备中`, then `failed` / `预览素材生成失败，请重新生成`. The stored `error_code` is `preview_build_failed`.
- Preview `source_version` is the first 16 hex characters of SHA-256 over the stored chart path. The frontend uses that value only as a preview reload key. Two servers produce the same version for the same stored path; independently stored charts can differ because the paths differ.
- `server: uvicorn` is omitted. It identifies the Python process and is unused by the same-origin SPA and uncached nginx `/api/` proxy.
