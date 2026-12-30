# Bun + Elysia backend

This is the current production backend. Production systemd runs from
`/opt/zppz/backend-ts` with `BACKEND_RUNTIME=bun`, serving `bun src/server.ts`
plus the submission and webhook workers (`submissionWorker.ts` and
`webhookWorker.ts`), and `/health` returns 200. The Python FastAPI backend in
`backend/` is retained for rollback: set the `BACKEND_RUNTIME` Actions variable
to `python` and deploy again to switch back.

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
use `scripts/deploy_remote.sh`; the deployment workflow defaults
`BACKEND_RUNTIME` to `bun` when the Actions variable is unset, while running
the script directly without `BACKEND_RUNTIME` still defaults to `python`.
`tests/deploy.test.ts` runs that script against a temporary directory with
stand-ins for sudo, systemd and Python.

OpenAPI is generated from the Elysia route declarations and the schemas in
`src/openapi/`; `frontend check:api` exports that Bun-generated document.
Upload, confirmation, track, and identity constants shared with the frontend
live in the repository-root `shared/contracts.ts`.
