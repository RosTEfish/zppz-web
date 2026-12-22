"""Single extracted-file storage for chart submissions and admin imports."""

from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from app.modules.downloads import DownloadEntry, safe_download_name
from app.modules.guess_game.importer import (
    COVER_CONTENT_TYPES,
    VIDEO_MEMBER_NAMES,
    ArchiveParseError,
    ParsedArchive,
    PreparedArchive,
    _detect_cover_format,
    _normalized_selection,
    _prepared_result,
    _public_file_name,
    _read_public_maidata_bytes,
    extract_all_archive_members,
    prepare_archive,
)
from app.modules.object_storage import get_object_store, materialized_object

logger = logging.getLogger(__name__)
MANIFEST_NAME = "manifest.json"
EXTRACTED_SCHEMA = 1
ZipStyle = Literal["original", "public"]
STORED_MEDIA_SUFFIXES = {".mp3", ".ogg", ".jpg", ".jpeg", ".png", ".webp", ".mp4"}
REBUILT_ARCHIVE_SUFFIXES = {".7z", ".rar"}


@dataclass(frozen=True)
class ChartMember:
    name: str
    size: int
    key: str


@dataclass(frozen=True)
class ChartManifest:
    original_file_name: str
    members: tuple[ChartMember, ...]
    public_files: tuple[tuple[str, str], ...]
    storage_path: str

    @property
    def prefix(self) -> str:
        return self.storage_path.rsplit("/", 1)[0]

    def member_map(self) -> dict[str, ChartMember]:
        return {item.name: item for item in self.members}


def is_extracted_storage(storage_path: str | None) -> bool:
    return bool(storage_path) and str(storage_path).replace("\\", "/").endswith(f"/{MANIFEST_NAME}")


def member_compress_type(member_name: str) -> int:
    suffix = Path(member_name).suffix.lower()
    return ZIP_STORED if suffix in STORED_MEDIA_SUFFIXES else ZIP_DEFLATED


def needs_generated_original_zip(storage_path: str | None, file_name: str = "") -> bool:
    if is_extracted_storage(storage_path):
        return True
    suffix = Path(file_name or storage_path or "").suffix.lower() or Path(storage_path or "").suffix.lower()
    return suffix in REBUILT_ARCHIVE_SUFFIXES


def zip_download_name(original_file_name: str, fallback: str = "chart.zip") -> str:
    stem = Path(original_file_name or fallback).stem or Path(fallback).stem
    return safe_download_name(f"{stem}.zip", fallback)


def files_prefix(event_id: int, source_kind: str, source_id: int, version: str) -> str:
    if source_kind == "admin":
        return f"events/{event_id}/admin-guess/{source_id}/files/{version}"
    return f"events/{event_id}/submissions/{source_id}/files/{version}"


def member_object_key(prefix: str, member_name: str) -> str:
    return f"{prefix}/members/{member_name}"


def load_manifest(storage_path: str) -> ChartManifest:
    if not is_extracted_storage(storage_path):
        raise ArchiveParseError("投稿尚未迁移为解压文件")
    try:
        payload = json.loads(get_object_store().get_bytes(storage_path).decode("utf-8"))
    except Exception as exc:
        raise ArchiveParseError("谱面文件清单无法读取") from exc
    if not isinstance(payload, dict) or int(payload.get("schema") or 0) != EXTRACTED_SCHEMA:
        raise ArchiveParseError("谱面文件清单无效")
    prefix = storage_path.rsplit("/", 1)[0]
    members = []
    for item in payload.get("members") or []:
        name = str(item.get("name") or "")
        if not name:
            raise ArchiveParseError("谱面文件清单无效")
        members.append(
            ChartMember(
                name=name,
                size=int(item.get("size") or 0),
                key=str(item.get("key") or member_object_key(prefix, name)),
            )
        )
    public_files = tuple(
        (str(item.get("output_name") or ""), str(item.get("member_name") or ""))
        for item in payload.get("public_files") or []
        if item.get("output_name") and item.get("member_name")
    )
    return ChartManifest(
        original_file_name=str(payload.get("original_file_name") or "chart.zip"),
        members=tuple(members),
        public_files=public_files,
        storage_path=storage_path,
    )


def verify_extracted_chart(storage_path: str) -> ChartManifest:
    manifest = load_manifest(storage_path)
    store = get_object_store()
    names = {item.name for item in manifest.members}
    required = {member_name for _, member_name in manifest.public_files}
    if not required.issubset(names):
        raise ArchiveParseError("解压文件不完整")
    if not any(Path(name).name.casefold() == "maidata.txt" for name in names):
        raise ArchiveParseError("解压文件缺少 maidata.txt")
    for member in manifest.members:
        try:
            info = store.head(member.key)
        except Exception as exc:
            raise ArchiveParseError(f"解压文件缺失: {member.name}") from exc
        if info.size != member.size:
            raise ArchiveParseError(f"解压文件大小不一致: {member.name}")
    return manifest


def store_prepared_chart(
    *,
    event_id: int,
    source_kind: str,
    source_id: int,
    original_file_name: str,
    prepared: PreparedArchive,
) -> str:
    if not prepared.members:
        raise ArchiveParseError("压缩包成员尚未完整解压")
    version = uuid4().hex
    prefix = files_prefix(event_id, source_kind, source_id, version)
    store = get_object_store()
    created: list[str] = []
    members_payload = []
    try:
        for name, path in sorted(prepared.members.items()):
            key = member_object_key(prefix, name)
            store.put_file(key, path, content_type="application/octet-stream")
            created.append(key)
            members_payload.append({"name": name, "size": path.stat().st_size, "key": key})
        public_files = _public_files_from_members(prepared.members)
        manifest_key = f"{prefix}/{MANIFEST_NAME}"
        payload = {
            "schema": EXTRACTED_SCHEMA,
            "original_file_name": original_file_name,
            "members": members_payload,
            "public_files": public_files,
        }
        store.put_bytes(
            manifest_key,
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
            content_type="application/json",
        )
        created.append(manifest_key)
        verify_extracted_chart(manifest_key)
        return manifest_key
    except Exception:
        for key in created:
            try:
                store.delete(key)
            except Exception:
                logger.exception("Failed to roll back incomplete extracted chart object %s", key)
        raise


def _public_files_from_members(members: dict[str, Path]) -> list[dict[str, str]]:
    names = list(members)
    maidata_name, track_name, cover_name, video_name = _normalized_selection(names)
    detected = _detect_cover_format(members[cover_name].read_bytes())
    public_files = [
        {"output_name": "maidata.txt", "member_name": maidata_name},
        {"output_name": _public_file_name("track", track_name), "member_name": track_name},
        {"output_name": f"bg{detected.suffix}", "member_name": cover_name},
    ]
    if video_name:
        public_files.append({"output_name": Path(video_name).name.lower(), "member_name": video_name})
    return public_files


def extracted_object_keys(storage_path: str | None) -> list[str]:
    if not storage_path:
        return []
    if not is_extracted_storage(storage_path):
        return [storage_path]
    prefix = storage_path.rsplit("/", 1)[0] + "/"
    keys = get_object_store().list_keys(prefix)
    if storage_path not in keys:
        keys.append(storage_path)
    return keys


def enqueue_chart_storage_deletion(db, storage_path: str | None, public_storage_path: str | None = None) -> None:
    from app.modules.submissions.service import enqueue_storage_deletion

    for key in extracted_object_keys(storage_path):
        enqueue_storage_deletion(db, key)
    enqueue_storage_deletion(db, public_storage_path)


@contextmanager
def materialized_members(manifest: ChartManifest) -> Iterator[dict[str, Path]]:
    store = get_object_store()
    if store.backend == "local":
        files = {}
        for member in manifest.members:
            path = store._path(member.key)
            if not path.is_file():
                raise ArchiveParseError(f"解压文件缺失: {member.name}")
            files[member.name] = path
        yield files
        return
    with TemporaryDirectory(prefix="zppz-chart-members-") as directory:
        root = Path(directory)
        files = {}
        for member in manifest.members:
            target = root / Path(*Path(member.name).parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            store.download_to(member.key, target)
            files[member.name] = target
        yield files


def parse_stored_chart(storage_path: str) -> ParsedArchive:
    with TemporaryDirectory(prefix="zppz-parse-stored-") as directory:
        return prepare_stored_chart(storage_path, Path(directory) / "assets").parsed


def prepare_stored_chart(storage_path: str, destination: Path) -> PreparedArchive:
    if not is_extracted_storage(storage_path):
        suffix = Path(storage_path).suffix.lower()
        with materialized_object(storage_path, suffix) as archive_path:
            return prepare_archive(archive_path, destination)
    manifest = verify_extracted_chart(storage_path)
    with materialized_members(manifest) as members:
        return _prepared_from_members(manifest, members, destination)


def _prepared_from_members(
    manifest: ChartManifest,
    members: dict[str, Path],
    destination: Path,
) -> PreparedArchive:
    destination.mkdir(parents=True, exist_ok=True)
    names = list(members)
    maidata_name, track_name, cover_name, video_name = _normalized_selection(names)
    files: dict[str, Path] = {}
    selected = (
        ("maidata.txt", maidata_name),
        (_public_file_name("track", track_name), track_name),
        (_public_file_name("bg", cover_name), cover_name),
    )
    if video_name:
        selected += ((Path(video_name).name.lower(), video_name),)
    copied_members: dict[str, Path] = {}
    members_root = destination / "members"
    for original, source in members.items():
        target = members_root / Path(*Path(original).parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source.read_bytes())
        copied_members[original] = target
    for output_name, original in selected:
        target = destination / output_name
        target.write_bytes(copied_members[original].read_bytes())
        files[output_name] = target
    prepared = _prepared_result(destination / "maidata.txt", files)
    parsed = ParsedArchive(
        prepared.parsed.title,
        prepared.parsed.author,
        prepared.parsed.levels,
        prepared.parsed.cover_bytes,
        prepared.parsed.cover_suffix,
        prepared.parsed.warnings,
        prepared.parsed.track_duration_seconds,
        archive_path=None,
        public_files=prepared.parsed.public_files,
        has_readme=any(
            Path(name).name.casefold() == "readme" or Path(name).name.casefold().startswith("readme.")
            for name in members
        ),
    )
    return PreparedArchive(parsed, prepared.files, copied_members)


def write_chart_zip(target: Path, storage_path: str, *, style: ZipStyle, original_file_name: str = "") -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f".{uuid4().hex}.tmp")
    try:
        if is_extracted_storage(storage_path):
            manifest = verify_extracted_chart(storage_path)
            with materialized_members(manifest) as members:
                _write_zip_from_members(temporary, manifest, members, style=style)
        else:
            _write_zip_from_legacy_archive(temporary, storage_path, style=style)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def _write_zip_from_members(
    target: Path,
    manifest: ChartManifest,
    members: dict[str, Path],
    *,
    style: ZipStyle,
) -> None:
    with ZipFile(target, "w", allowZip64=True) as archive:
        if style == "original":
            for member in manifest.members:
                archive.write(
                    members[member.name],
                    arcname=member.name,
                    compress_type=member_compress_type(member.name),
                )
            return
        public_files = _public_members_for_download(manifest, members)
        for output_name, member_name in public_files:
            source = members[member_name]
            compression = ZIP_DEFLATED if output_name == "maidata.txt" else ZIP_STORED
            if output_name == "maidata.txt":
                archive.writestr(output_name, _read_public_maidata_bytes(source), compress_type=compression)
            else:
                archive.write(source, arcname=output_name, compress_type=compression)


def _public_members_for_download(
    manifest: ChartManifest,
    members: dict[str, Path],
) -> list[tuple[str, str]]:
    selected = list(manifest.public_files)
    if not selected:
        names = list(members)
        maidata_name, track_name, cover_name, video_name = _normalized_selection(names)
        selected = [
            ("maidata.txt", maidata_name),
            (_public_file_name("track", track_name), track_name),
            (_public_file_name("bg", cover_name), cover_name),
        ]
        if video_name:
            selected.append((Path(video_name).name.lower(), video_name))
    cover = next(((output, member) for output, member in selected if output.startswith("bg.") and not output.endswith(".mp4")), None)
    if cover:
        detected = _detect_cover_format(members[cover[1]].read_bytes())
        selected = [
            (f"bg{detected.suffix}", member) if output == cover[0] else (output, member)
            for output, member in selected
        ]
    order = ["maidata.txt", "track.mp3", "track.ogg", "bg.jpg", "bg.png", "bg.webp", *VIDEO_MEMBER_NAMES]
    rank = {name: index for index, name in enumerate(order)}
    return sorted(selected, key=lambda item: rank.get(item[0], 99))


def _write_zip_from_legacy_archive(target: Path, storage_path: str, *, style: ZipStyle) -> None:
    suffix = Path(storage_path).suffix.lower()
    with materialized_object(storage_path, suffix) as archive_path:
        if style == "original" and suffix == ".zip":
            target.write_bytes(archive_path.read_bytes())
            return
        with TemporaryDirectory(prefix="zppz-legacy-zip-") as directory:
            root = Path(directory)
            if style == "original":
                members = extract_all_archive_members(archive_path, root)
                with ZipFile(target, "w", allowZip64=True) as archive:
                    for name, path in members.items():
                        archive.write(path, arcname=name, compress_type=member_compress_type(name))
                return
            prepared = prepare_archive(archive_path, root / "assets")
            from app.modules.guess_game.importer import build_public_package_from_files

            build_public_package_from_files(target, prepared.files)


def chart_zip_response(storage_path: str, file_name: str, *, style: ZipStyle):
    from fastapi.responses import FileResponse

    from app.modules.downloads import DOWNLOAD_HEADERS

    directory = TemporaryDirectory(prefix="zppz-chart-zip-")
    target = Path(directory.name) / "chart.zip"
    try:
        write_chart_zip(target, storage_path, style=style)
    except Exception:
        directory.cleanup()
        raise
    response = FileResponse(target, filename=file_name, headers=DOWNLOAD_HEADERS)
    response.background = _cleanup_tempdir(directory)
    return response


def _cleanup_tempdir(directory: TemporaryDirectory):
    from starlette.background import BackgroundTask

    return BackgroundTask(directory.cleanup)


def extracted_source_size(storage_path: str) -> int:
    return sum(member.size for member in load_manifest(storage_path).members)


def chart_zip_size(storage_path: str, *, style: ZipStyle) -> int:
    with TemporaryDirectory(prefix="zppz-chart-zip-size-") as directory:
        target = Path(directory) / "chart.zip"
        write_chart_zip(target, storage_path, style=style)
        return target.stat().st_size


def prepare_chart_zip_entry(storage_path: str, archive_name: str, *, style: ZipStyle) -> tuple[DownloadEntry, Path, TemporaryDirectory]:
    directory = TemporaryDirectory(prefix="zppz-batch-chart-")
    target = Path(directory.name) / "chart.zip"
    write_chart_zip(target, storage_path, style=style)
    return DownloadEntry(path=target, archive_name=archive_name), target, directory


def preview_keys_from_manifest(storage_path: str) -> dict[str, str | None]:
    manifest = verify_extracted_chart(storage_path)
    members = manifest.member_map()
    public = {output: member for output, member in manifest.public_files}
    if not public:
        names = [item.name for item in manifest.members]
        maidata_name, track_name, cover_name, video_name = _normalized_selection(names)
        public = {
            "maidata.txt": maidata_name,
            _public_file_name("track", track_name): track_name,
            _public_file_name("bg", cover_name): cover_name,
        }
        if video_name:
            public[Path(video_name).name.lower()] = video_name
    track_name = next((name for name in ("track.mp3", "track.ogg") if name in public), "")
    background_name = next((name for name in ("bg.png", "bg.jpg", "bg.webp") if name in public), "")
    video_name = next((name for name in VIDEO_MEMBER_NAMES if name in public), None)
    cover_member = public.get(background_name)
    background_mime = COVER_CONTENT_TYPES.get(Path(background_name).suffix.lower(), "application/octet-stream")
    if cover_member:
        with materialized_members(manifest) as files:
            detected = _detect_cover_format(files[cover_member].read_bytes())
            background_name = f"bg{detected.suffix}"
            background_mime = detected.content_type
    return {
        "maidata_key": members[public["maidata.txt"]].key if "maidata.txt" in public else None,
        "track_key": members[public[track_name]].key if track_name else None,
        "background_key": members[cover_member].key if cover_member else None,
        "video_key": members[public[video_name]].key if video_name else None,
        "track_name": track_name,
        "background_name": background_name,
        "video_name": video_name,
        "maidata_mime": "text/plain; charset=utf-8",
        "track_mime": "audio/mpeg" if track_name == "track.mp3" else "audio/ogg",
        "background_mime": background_mime,
        "video_mime": "video/mp4" if video_name else None,
    }


def migrate_legacy_chart(
    *,
    event_id: int,
    source_kind: str,
    source_id: int,
    storage_path: str,
    original_file_name: str,
) -> str:
    """Extract a legacy archive into verified member storage without deleting sources."""
    if is_extracted_storage(storage_path):
        verify_extracted_chart(storage_path)
        return storage_path
    suffix = Path(storage_path).suffix.lower() or Path(original_file_name).suffix.lower()
    with materialized_object(storage_path, suffix) as archive_path:
        with TemporaryDirectory(prefix="zppz-migrate-chart-") as directory:
            prepared = prepare_archive(archive_path, Path(directory) / "assets")
            return store_prepared_chart(
                event_id=event_id,
                source_kind=source_kind,
                source_id=source_id,
                original_file_name=original_file_name,
                prepared=prepared,
            )


# Re-export parse_archive for callers that still inspect uploaded packages.
__all__ = [
    "ChartManifest",
    "chart_zip_response",
    "chart_zip_size",
    "enqueue_chart_storage_deletion",
    "extracted_object_keys",
    "extracted_source_size",
    "is_extracted_storage",
    "load_manifest",
    "member_compress_type",
    "migrate_legacy_chart",
    "needs_generated_original_zip",
    "parse_stored_chart",
    "prepare_chart_zip_entry",
    "prepare_stored_chart",
    "preview_keys_from_manifest",
    "store_prepared_chart",
    "verify_extracted_chart",
    "write_chart_zip",
    "zip_download_name",
]
