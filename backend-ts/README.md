# Bun + Elysia backend (pre-cutover)

This directory is the in-progress replacement for `backend/`. Production still
starts the Python FastAPI process. Do not point systemd at this tree until the
parity checklist in the pull request is complete.

```bash
cd backend-ts
bun install
DATA_DIR=./data DATABASE_URL=sqlite:///./data/zppz_v2.db ADMIN_SEED_PASSWORD=change-me bun run db:prepare
bun run start
bun test
bun src/cli/exportOpenapi.ts
bun src/cli/manage.ts migrate-extracted-charts --dry-run
```

Local Compose builds this tree for the API and workers. Production deploy still
runs `python -m app.prepare` and uvicorn.
