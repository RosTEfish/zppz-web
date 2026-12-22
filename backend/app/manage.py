"""Backend-only management commands."""

from __future__ import annotations

import argparse
from typing import TypedDict
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from sqlalchemy import select, update
from sqlalchemy.orm import Session, selectinload

from app.core.config import get_settings
from app.core.security import OWNER_ROLE, ensure_roles
from app.core.time import utc_now
from app.db.session import SessionLocal
from app.models import PreviewBundle, Role, SubmissionProcessingJob, User
from app.modules.object_storage import get_object_store
from app.modules.preview.service import manifest_payload


class SetOwnerResult(TypedDict):
    user_code: str
    previous_owner_codes: list[str]
    changed: bool


def set_owner(db: Session, user_code: str) -> SetOwnerResult:
    """Make one active account the unique owner in a single transaction."""
    normalized_code = str(user_code or "").strip()
    if not normalized_code:
        raise ValueError("user_code cannot be empty")

    try:
        roles = ensure_roles(db, commit=False)
        owner_role = db.scalar(
            select(Role)
            .where(Role.name == OWNER_ROLE)
            .with_for_update()
        )
        if owner_role is None:
            raise RuntimeError("owner role was not initialized")
        target = db.scalar(
            select(User)
            .options(selectinload(User.roles))
            .where(User.user_code == normalized_code)
        )
        if target is None:
            raise ValueError(f"user not found: {normalized_code}")
        if not target.is_active:
            raise ValueError(f"user is inactive: {normalized_code}")

        admin_role = roles["admin"]
        target_was_owner = target.has_role(OWNER_ROLE)
        current_owners = db.scalars(
            select(User)
            .options(selectinload(User.roles))
            .where(User.roles.any(Role.name == OWNER_ROLE))
        ).all()
        previous_owner_codes: list[str] = []
        for current_owner in current_owners:
            if current_owner.id == target.id:
                continue
            previous_owner_codes.append(current_owner.user_code)
            current_owner.roles = [role for role in current_owner.roles if role.name != OWNER_ROLE]
            if not current_owner.has_role("admin"):
                current_owner.roles.append(admin_role)

        if not target_was_owner:
            target.roles.append(owner_role)

        db.commit()
        return {
            "user_code": target.user_code,
            "previous_owner_codes": previous_owner_codes,
            "changed": bool(previous_owner_codes) or not target_was_owner,
        }
    except Exception:
        db.rollback()
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Backend management commands")
    subparsers = parser.add_subparsers(dest="command", required=True)
    set_owner_parser = subparsers.add_parser("set-owner", help="grant the unique owner role")
    set_owner_parser.add_argument("--user-code", required=True, help="existing active account code")
    subparsers.add_parser("storage-check", help="verify configured object storage read/write access")
    subparsers.add_parser("preview-check", help="verify preview configuration and one real manifest when available")
    subparsers.add_parser("worker-check", help="verify the persistent processing queue is readable")
    subparsers.add_parser(
        "worker-recover",
        help="requeue processing jobs after the previous worker has been stopped",
    )
    migrate_parser = subparsers.add_parser(
        "migrate-extracted-charts",
        help="extract stored chart archives into member files; delete sources only after verification",
    )
    migrate_parser.add_argument("--dry-run", action="store_true", help="report planned work without writing")
    migrate_parser.add_argument("--limit", type=int, default=None, help="maximum charts to inspect")
    migrate_parser.add_argument("--event-id", type=int, default=None, help="restrict migration to one event")
    args = parser.parse_args(argv)

    if args.command == "set-owner":
        try:
            with SessionLocal() as db:
                result = set_owner(db, args.user_code)
        except ValueError as exc:
            parser.error(str(exc))
        print(f"owner set to {result['user_code']}")
        if result["previous_owner_codes"]:
            print(f"previous owners demoted: {', '.join(result['previous_owner_codes'])}")
        return 0

    if args.command == "storage-check":
        get_object_store().check()
        print(f"object storage check passed ({get_object_store().backend})")
        return 0

    if args.command == "preview-check":
        settings = get_settings()
        settings.validate_preview()
        if not settings.preview_enabled:
            print("preview is disabled")
            return 0
        with SessionLocal() as db:
            bundle = db.scalar(
                select(PreviewBundle)
                .where(PreviewBundle.status == "ready")
                .order_by(PreviewBundle.updated_at.desc())
                .limit(1)
            )
            if bundle is None:
                print("preview configuration passed; no ready manifest exists yet")
                return 0
            payload = manifest_payload(db, bundle, base_url="http://127.0.0.1")
        assets = payload.get("assets")
        if not assets:
            raise RuntimeError("ready preview bundle did not produce assets")
        if get_object_store().backend == "r2":
            for name in ("maidata_url", "track_url", "background_url"):
                asset_url = assets[name]
                if urlparse(str(asset_url)).scheme != "https":
                    raise RuntimeError(f"{name} must be an https URL")
                # URLs come from our own ready manifest, and the scheme is checked above.
                request = Request(asset_url, headers={"Range": "bytes=0-0"})  # noqa: S310
                with urlopen(request, timeout=15) as response:  # noqa: S310
                    if response.status not in {200, 206}:
                        raise RuntimeError(f"{name} returned HTTP {response.status}")
        print(f"preview manifest check passed ({payload['source_version']})")
        return 0

    if args.command == "worker-check":
        with SessionLocal() as db:
            pending = db.scalar(
                select(SubmissionProcessingJob.id)
                .where(SubmissionProcessingJob.status.in_(("queued", "processing")))
                .limit(1)
            )
        print(f"worker queue check passed (pending={'yes' if pending else 'no'})")
        return 0

    if args.command == "worker-recover":
        with SessionLocal() as db:
            result = db.execute(
                update(SubmissionProcessingJob)
                .where(SubmissionProcessingJob.status == "processing")
                .values(
                    status="queued",
                    lease_until=None,
                    next_attempt_at=utc_now(),
                    error_code="",
                    error_message="",
                )
            )
            db.commit()
        print(f"worker recovery queued {result.rowcount} interrupted job(s)")
        return 0

    if args.command == "migrate-extracted-charts":
        from app.modules.chart_migration import migrate_extracted_charts

        with SessionLocal() as db:
            result = migrate_extracted_charts(
                db,
                dry_run=args.dry_run,
                limit=args.limit,
                event_id=args.event_id,
            )
        print(
            "extracted chart migration "
            f"{'dry-run ' if args.dry_run else ''}"
            f"scanned={result.scanned} migrated={result.migrated} "
            f"already_extracted={result.already_extracted} skipped={result.skipped} "
            f"failed={result.failed} deleted_sources={result.deleted_sources}"
        )
        for error in result.errors:
            print(error)
        return 1 if result.failed else 0

    parser.error("unknown command")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
