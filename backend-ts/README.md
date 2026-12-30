# Bun + Elysia backend (pre-cutover)

This directory is the in-progress replacement for `backend/`. Production still
starts the Python FastAPI process. Do not set the `BACKEND_RUNTIME` Actions
variable to `bun` until the differences listed in `PARITY.md` are closed or
accepted.

```bash
cd backend-ts
bun install
DATA_DIR=./data DATABASE_URL=sqlite:///./data/zppz_v2.db ADMIN_SEED_PASSWORD=change-me bun run db:prepare
bun run start
bun test
bun src/cli/exportOpenapi.ts
bun src/cli/manage.ts migrate-extracted-charts --dry-run
```

Compare a freshly prepared local database against Python, then compare audio
duration and maidata formatting on local fixtures:

```bash
PYTHONPATH=/path/to/python/deps python3 scripts/compare_backends.py --self-check
PYTHONPATH=/path/to/python/deps python3 scripts/compare_backends.py
PYTHONPATH=/path/to/python/deps python3 scripts/compare_backends.py --thumbnails-only
```

The production database is not used.

Local Compose builds this tree for the API and workers. Production deploys
use `scripts/deploy_remote.sh`, which starts Python unless `BACKEND_RUNTIME=bun`.
`tests/deploy.test.ts` runs that script against a temporary directory with
stand-ins for sudo, systemd and Python.

OpenAPI is generated from the Elysia route declarations and the schemas in
`src/openapi/`; `frontend check:api` exports that Bun-generated document.
Upload, confirmation, track, and identity constants shared with the frontend
live in the repository-root `shared/contracts.ts`.
