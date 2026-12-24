# Agent Notes

## Project Snapshot

- Stack: React 19 + Vite + TypeScript frontend, FastAPI + SQLAlchemy + Alembic backend.
- Frontend lives in `frontend/`; backend lives in `backend/`. `backend-ts/` is the pre-cutover Bun + Elysia port; production deploy still starts Python.
- Static event assets live in `bg/`, `ruleDetail/`, and `banlist/`; backend startup copies them into the configured data directory.
- Production deploy is driven by `.github/workflows/deploy.yml` and `scripts/deploy_remote.sh`.

## Frontend

- Main app file: `frontend/src/App.tsx`.
- Main stylesheet: `frontend/src/index.css`.
- Design system contract: `frontend/DESIGN.md`; read it before any UI change and trace every token/component back to it.
- Font declarations live in `frontend/src/fonts.css` and are injected asynchronously from `main.tsx`; never import `@fontsource/*` stylesheets directly elsewhere.
- API client: `frontend/src/api/v1.ts`.
- Local commands:
  - `cd frontend && bun run lint`
  - `cd frontend && bun run test`
  - `cd frontend && bun run build`
  - `cd frontend && bun run dev`

## Backend

- FastAPI entrypoint: `backend/app/main.py`.
- Requirements: `backend/requirements.txt`.
- Local run command from `backend/`:
  - `uvicorn app.main:app --reload --port 8000`
- Lint and the coverage gate, from `backend/` after `pip install -r requirements-dev.txt`:
  - `python -m ruff check app tests alembic`
  - `python -m pytest -q --cov=app --cov-report=term-missing:skip-covered`
- The line-coverage floor is `fail_under` in `backend/pyproject.toml`. Ruff selects `F`, `E`, `I`, `B`, `UP`, and `S`, with `E501` and `S101` ignored. mypy is not in CI yet.
- Permission bootstrap/sync logic is in `backend/app/db/bootstrap.py`.
- Chart archive extraction: zip, 7z, and rar uploads are listed and extracted with the external `7z` program. The process is killable and still rejects path traversal, symbolic links, encrypted archives, oversized members, and excessive compression ratios before extracted files are accepted. If `7z` is missing, extraction fails with a clear error and does not fall back to Python zip/7z/rar libraries. Production deploy installs `7z` with apt on Debian/Ubuntu and dnf on Fedora. Fedora's `7zip` package omits RAR, so deploy installs official 7-Zip at `/usr/local/bin/7z` when `7z i` does not list rar. `tools/zppz-chart-validate` remains in the tree as the previous zip/7z sandbox, but upload validation no longer uses it because that helper extracts with Rust zip/7z crates rather than `7z`, and it never handled rar.

## Deployment Notes

- Production deployment is fully automated through GitHub Actions. A push to `main` runs `.github/workflows/deploy.yml`, which verifies the project and invokes `scripts/deploy_remote.sh`; do not design required release steps that depend on the user manually logging in over SSH. Pull requests run that same verify job and do not deploy. The deploy job reuses the frontend `dist` and `zppz-chart-validate` binary uploaded by verify. Verify runs `bun run precompress` after the frontend build so `frontend/dist` ships `.gz` (gzip level 9) and `.br` (Brotli quality 11) siblings. Host nginx is ops-managed: `infra/nginx/precompressed.conf.sample` is the `gzip_static` / `brotli_static` snippet; do not enable `brotli_static` in `infra/nginx/default.conf` (the Docker image has no ngx_brotli). No zstd.
- Any change involving Alembic migrations, database preparation, dependencies, bundled assets, environment variables, systemd, Nginx, or startup order must also be checked against the CI/CD workflow and remote deployment script. Update those files when the new release cannot deploy safely with the existing automation.
- Database migrations and other one-time preparation must run through `python -m app.prepare` before the new service is restarted. Application startup only checks that the schema is current; it must not be relied on to perform migrations in each worker.
- Keep deployment preparation non-interactive and idempotent. GitHub Actions should validate the full Alembic chain on a fresh temporary database and execute `python -m app.prepare` twice so repeated automatic deployments remain safe.
- A successful local implementation is not complete if CI/CD cannot carry it to production automatically. Final verification for deployment-affecting work must include the relevant GitHub Actions commands and the ordering `verify -> upload -> prepare/migrate -> restart -> health check`.
- Manual server commands may be documented only as recovery procedures, not as the normal deployment path.
- The server systemd service is `zppz-web.service`. The worker unit, when installed, is `zppz-web-worker.service`.
- Production runs one submission worker (`python -m app.worker`) plus `app.webhook_worker`. ser1 has about 1.6G RAM; do not start a second submission worker from `scripts/run_web_with_worker.sh` or `app.worker_supervisor`. Deploy asserts that count.
- Optional observability is env-gated. `SENTRY_DSN` empty disables Sentry. `GET /api/v1/admin/metrics` is Prometheus text for an admin session or `METRICS_TOKEN` bearer. The cleanup submission worker logs `contest_signals` JSON. Values live in `$DEPLOY_PATH/.env` (default `/opt/zppz/.env`); do not put a DSN in git or the GitHub Actions storage env.
- Service command:
  - `uvicorn app.main:app --host 127.0.0.1 --port 8000`
- If deploy reports port `8000` already in use, inspect stale `uvicorn app.main:app` processes on the server before restarting.
- Password hashing uses `pwdlib[argon2,bcrypt]` (Argon2id for new hashes). Legacy plain bcrypt and passlib `$bcrypt-sha256$` hashes are verified at login and rewritten to Argon2id. Do not reintroduce `passlib` or pin `bcrypt==4.0.1`; pwdlib's bcrypt extra requires `bcrypt>=4.1.2`.

## UI Notes

- `frontend/DESIGN.md` is the visual contract: premium light theme, evergreen accent.
- Use one interaction accent family: evergreen `#176B52` / `#0E523E`; gold `#C9973B` is decorative only and must never color interactive elements.
- Keep admin pages dense and operational; keep participant pages clearer and more event-facing.
- Keep homepage copy concise and avoid long marketing text.
- Event art in `bg/` is served via `GET /api/v1/assets/backgrounds` as WebP (prepare converts PNG/JPEG). Frontend resolves `banner` / `post` / `square` (optional `{edition}_` prefix) in `frontend/src/utils/backgroundAssets.ts`, preferring `.webp`.
- `EventThemeProvider` extracts a palette from the hero/brand image (`extractImagePalette`) and rebuilds the MUI theme + `--zppz-*` CSS variables so chrome matches the event art while keeping accessible contrast.
- Login ↔ app shell uses `navigateWithViewTransition` (View Transitions API + reduced-motion fallback).

## Performance Notes

- Guess chart list serialization should stay bulk-based: aggregate vote counts once per list in `backend/app/modules/common.py` instead of counting per chart.
- User role-heavy admin pages should eager-load roles with `selectinload(User.roles)` to avoid N+1 queries.
- Frontend hashed build assets under `/assets` should be served with long immutable cache headers; `index.html` stays no-cache.
- Frontend comment creation can prepend the returned comment locally instead of refetching the whole comment list.
- Vite `manualChunks` groups react, @mui/material+@emotion, and router/SWR into stable vendor chunks; keep `@mui/x-*` out of `vendor-mui` so DataGrid and date-pickers stay lazy-loaded.
- The render-blocking stylesheet stays minimal; font declarations ship as a separate non-blocking stylesheet (`fonts.css?url` injected in `main.tsx`).
- Entry/chunk budgets are enforced by `bun run check:bundle` (500 KiB raw / 160 KiB gzip per chunk); run a build after adding eager dependencies.
- Chinese body text uses the system sans stack in `fontSans`. `fonts.css` may load Outfit 400/600/700 and generated Noto Serif SC 700 files only: a common-character subset plus unicode-range slices of the same chinese-simplified face. `bun run build` regenerates those files via `generate:fonts`. Do not reintroduce downloaded Noto Sans SC weights or the unsplit `chinese-simplified-700.css` file. The bundle check rejects emitted Noto Sans font files, a missing common subset, and oversized slices.

## Git Notes

- `main` is the single shared branch; prefer `git revert` for public rollback rather than rewriting published history.
