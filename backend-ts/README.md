# Bun + Elysia backend

This is the current production backend. Production systemd runs from
`/opt/zppz/backend-ts`, serving `bun src/server.ts` plus the submission and
webhook workers (`submissionWorker.ts` and `webhookWorker.ts`), and `/health`
returns 200.

```bash
cd backend-ts
bun install
DATA_DIR=./data DATABASE_URL=sqlite:///./data/zppz_v2.db ADMIN_SEED_PASSWORD=change-me bun run db:prepare
bun run start
bun test
bun src/cli/exportOpenapi.ts
bun src/cli/manage.ts migrate-extracted-charts --dry-run
```

Local Compose builds this tree for the API and workers. Production deploys
use `scripts/deploy_remote.sh` and always start Bun. `tests/deploy.test.ts`
runs that script against a temporary directory with stand-ins for sudo and
systemd.

OpenAPI is generated from the Elysia route declarations and the schemas in
`src/openapi/`; `frontend check:api` exports that Bun-generated document.
Upload, confirmation, track, and identity constants shared with the frontend
live in the repository-root `shared/contracts.ts`.
