"""Deliberate, resumable migration from stored archives to extracted chart files."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models import AdminGuessArchive, PreviewBundle, Submission
from app.modules.chart_storage import (
    extracted_object_keys,
    is_extracted_storage,
    migrate_legacy_chart,
    verify_extracted_chart,
)
from app.modules.object_storage import get_object_store
from app.modules.preview.service import build_preview_bundle, commit_preview_nonfatal
from app.modules.submissions.service import drain_storage_deletions, enqueue_storage_deletion

logger = logging.getLogger(__name__)
LEGACY_RECORD_NAME = "legacy.json"


@dataclass
class ChartMigrationResult:
    scanned: int = 0
    migrated: int = 0
    already_extracted: int = 0
    skipped: int = 0
    failed: int = 0
    deleted_sources: int = 0
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "scanned": self.scanned,
            "migrated": self.migrated,
            "already_extracted": self.already_extracted,
            "skipped": self.skipped,
            "failed": self.failed,
            "deleted_sources": self.deleted_sources,
            "errors": list(self.errors),
        }


def migrate_extracted_charts(
    db: Session,
    *,
    dry_run: bool = False,
    limit: int | None = None,
    event_id: int | None = None,
) -> ChartMigrationResult:
    result = ChartMigrationResult()
    remaining = limit
    for row in _submission_rows(db, event_id):
        if remaining is not None and remaining <= 0:
            break
        result.scanned += 1
        remaining = None if remaining is None else remaining - 1
        _migrate_one(
            db,
            result,
            event_id=row.event_id,
            source_kind="submission",
            source_id=row.id,
            storage_path=row.storage_path,
            original_file_name=row.file_name,
            public_storage_path=row.public_storage_path,
            preview_source_type="submission",
            dry_run=dry_run,
            apply=lambda new_path, submission=row: _apply_submission(submission, new_path),
        )
    for row in _admin_rows(db, event_id):
        if remaining is not None and remaining <= 0:
            break
        result.scanned += 1
        remaining = None if remaining is None else remaining - 1
        _migrate_one(
            db,
            result,
            event_id=row.event_id,
            source_kind="admin",
            source_id=row.id,
            storage_path=row.storage_path,
            original_file_name=row.file_name,
            public_storage_path=None,
            preview_source_type="admin_archive",
            dry_run=dry_run,
            apply=lambda new_path, archive=row: setattr(archive, "storage_path", new_path),
        )
    return result


def _submission_rows(db: Session, event_id: int | None) -> list[Submission]:
    stmt = select(Submission).order_by(Submission.id.asc())
    if event_id is not None:
        stmt = stmt.where(Submission.event_id == event_id)
    return list(db.scalars(stmt).all())


def _admin_rows(db: Session, event_id: int | None) -> list[AdminGuessArchive]:
    stmt = select(AdminGuessArchive).order_by(AdminGuessArchive.id.asc())
    if event_id is not None:
        stmt = stmt.where(AdminGuessArchive.event_id == event_id)
    return list(db.scalars(stmt).all())


def _apply_submission(row: Submission, new_path: str) -> None:
    row.storage_path = new_path
    row.public_storage_path = None
    row.public_file_size = None
    if row.public_package_status != "purged":
        row.public_package_status = "ready"
        row.public_package_message = ""


def _legacy_record_key(storage_path: str) -> str:
    return f"{storage_path.rsplit('/', 1)[0]}/{LEGACY_RECORD_NAME}"


def _write_legacy_record(storage_path: str, payload: dict) -> None:
    get_object_store().put_bytes(
        _legacy_record_key(storage_path),
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        content_type="application/json",
    )


def _read_legacy_record(storage_path: str) -> dict:
    key = _legacy_record_key(storage_path)
    store = get_object_store()
    try:
        store.head(key)
    except Exception:
        return {}
    try:
        payload = json.loads(store.get_bytes(key).decode("utf-8"))
    except Exception:
        return {}
    return payload if isinstance(payload, dict) else {}


def _source_exists(key: str | None) -> bool:
    if not key:
        return False
    try:
        get_object_store().head(key)
        return True
    except Exception:
        return False


def _preview_copy_keys(db: Session, event_id: int, source_type: str, source_id: int) -> list[str]:
    bundle = db.scalar(
        select(PreviewBundle).where(
            PreviewBundle.event_id == event_id,
            PreviewBundle.source_type == source_type,
            PreviewBundle.source_id == source_id,
        )
    )
    if bundle is None:
        return []
    return [
        key
        for key in (bundle.maidata_key, bundle.track_key, bundle.background_key, bundle.video_key)
        if key and "/preview/" in key.replace("\\", "/")
    ]


def _leftover_keys(
    *,
    event_id: int,
    source_kind: str,
    source_id: int,
    storage_path: str,
    public_storage_path: str | None,
    preview_keys: list[str],
) -> list[str]:
    keys: list[str] = []
    if storage_path and not is_extracted_storage(storage_path):
        keys.append(storage_path)
    if public_storage_path:
        keys.append(public_storage_path)
    keys.extend(preview_keys)
    store = get_object_store()
    if source_kind == "submission":
        for prefix in (
            f"events/{event_id}/submissions/{source_id}/source/",
            f"events/{event_id}/submissions/{source_id}/public/",
            f"events/{event_id}/preview/submission/{source_id}/",
        ):
            keys.extend(store.list_keys(prefix))
    else:
        keys.extend(store.list_keys(f"events/{event_id}/preview/admin-archive/{source_id}/"))
    unique: list[str] = []
    seen: set[str] = set()
    for key in keys:
        if not key or key in seen or is_extracted_storage(key) or "/files/" in key.replace("\\", "/"):
            continue
        seen.add(key)
        unique.append(key)
    return unique


def _delete_verified_leftovers(db: Session, keys: list[str], extracted_path: str) -> int:
    verify_extracted_chart(extracted_path)
    deleted = 0
    store = get_object_store()
    for key in keys:
        if not _source_exists(key):
            continue
        try:
            store.delete(key)
            deleted += 1
        except Exception:
            logger.warning("Immediate leftover delete failed for %s; enqueueing", key, exc_info=True)
            enqueue_storage_deletion(db, key)
    if keys:
        db.commit()
        drain_storage_deletions(db)
    record_key = _legacy_record_key(extracted_path)
    if _source_exists(record_key) and not any(_source_exists(key) for key in keys):
        try:
            store.delete(record_key)
        except Exception:
            enqueue_storage_deletion(db, record_key)
            db.commit()
            drain_storage_deletions(db)
    return deleted


def _rebind_preview(
    db: Session,
    *,
    event_id: int,
    source_type: str,
    source_id: int,
    storage_path: str,
) -> None:
    if not get_settings().preview_enabled:
        return
    bundle = build_preview_bundle(
        db,
        event_id=event_id,
        source_type=source_type,
        source_id=source_id,
        source_storage_path=storage_path,
    )
    commit_preview_nonfatal(db, bundle)
    drain_storage_deletions(db)


def _migrate_one(
    db: Session,
    result: ChartMigrationResult,
    *,
    event_id: int,
    source_kind: str,
    source_id: int,
    storage_path: str,
    original_file_name: str,
    public_storage_path: str | None,
    preview_source_type: str,
    dry_run: bool,
    apply,
) -> None:
    label = f"{source_kind}:{source_id}"
    try:
        if is_extracted_storage(storage_path):
            verify_extracted_chart(storage_path)
            record = _read_legacy_record(storage_path)
            leftovers = _leftover_keys(
                event_id=event_id,
                source_kind=source_kind,
                source_id=source_id,
                storage_path=str(record.get("legacy_storage_path") or ""),
                public_storage_path=str(record.get("legacy_public_storage_path") or "") or None,
                preview_keys=_preview_copy_keys(db, event_id, preview_source_type, source_id),
            )
            if dry_run:
                result.already_extracted += 1
                return
            _rebind_preview(
                db,
                event_id=event_id,
                source_type=preview_source_type,
                source_id=source_id,
                storage_path=storage_path,
            )
            leftovers = _leftover_keys(
                event_id=event_id,
                source_kind=source_kind,
                source_id=source_id,
                storage_path=str(record.get("legacy_storage_path") or ""),
                public_storage_path=str(record.get("legacy_public_storage_path") or "") or None,
                preview_keys=_preview_copy_keys(db, event_id, preview_source_type, source_id),
            )
            result.deleted_sources += _delete_verified_leftovers(db, leftovers, storage_path)
            result.already_extracted += 1
            return

        if not storage_path or not _source_exists(storage_path):
            result.skipped += 1
            result.errors.append(f"{label}: 原始压缩包不存在，已跳过")
            return
        if dry_run:
            result.migrated += 1
            return

        new_path = migrate_legacy_chart(
            event_id=event_id,
            source_kind=source_kind,
            source_id=source_id,
            storage_path=storage_path,
            original_file_name=original_file_name,
        )
        try:
            verify_extracted_chart(new_path)
            _write_legacy_record(
                new_path,
                {
                    "legacy_storage_path": storage_path,
                    "legacy_public_storage_path": public_storage_path,
                },
            )
            apply(new_path)
            db.commit()
        except Exception:
            db.rollback()
            for key in extracted_object_keys(new_path):
                try:
                    get_object_store().delete(key)
                except Exception:
                    logger.exception("Failed to roll back extracted chart %s", key)
            raise

        _rebind_preview(
            db,
            event_id=event_id,
            source_type=preview_source_type,
            source_id=source_id,
            storage_path=new_path,
        )
        leftovers = _leftover_keys(
            event_id=event_id,
            source_kind=source_kind,
            source_id=source_id,
            storage_path=storage_path,
            public_storage_path=public_storage_path,
            preview_keys=_preview_copy_keys(db, event_id, preview_source_type, source_id),
        )
        result.deleted_sources += _delete_verified_leftovers(db, leftovers, new_path)
        result.migrated += 1
    except Exception as exc:
        db.rollback()
        result.failed += 1
        result.errors.append(f"{label}: {exc}")
        logger.exception("Extracted chart migration failed for %s", label)
