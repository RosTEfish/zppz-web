import shutil
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select

from app.core.config import get_settings
from app.db.bootstrap import seed_defaults
from app.db.session import Base, SessionLocal, engine
from app.main import app
from app.models import AdminGuessArchive, Event, GuessChart, PreviewBundle, Song, Submission, User
from app.modules.chart_migration import migrate_extracted_charts
from app.modules.chart_storage import is_extracted_storage, verify_extracted_chart


def cover_bytes(image_format: str) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (4, 4), "#2374d8").save(buffer, format=image_format)
    return buffer.getvalue()


PNG_COVER = cover_bytes("PNG")
WEBP_COVER = cover_bytes("WEBP")
TRACK_MP3 = (bytes.fromhex("FFFB9064") + bytes(413)) * 2
VIDEO_MP4 = b"video-payload"
README_TEXT = "submitter notes"
EXTRA_TEXT = "keep me"


@pytest.fixture(autouse=True)
def reset_db_and_files():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    with SessionLocal() as db:
        seed_defaults(db)
    settings = get_settings()
    old_preview = (
        settings.preview_enabled,
        settings.preview_player_url,
        settings.preview_player_origin,
        settings.preview_renderer_url,
    )
    settings.preview_enabled = True
    settings.preview_player_url = "https://preview.przppz.club/miaview/test/sdk/index.mjs"
    settings.preview_player_origin = "https://preview.przppz.club"
    settings.preview_renderer_url = ""
    shutil.rmtree(settings.data_dir / "pending", ignore_errors=True)
    shutil.rmtree(settings.data_dir / "events", ignore_errors=True)
    shutil.rmtree(settings.uploads_dir, ignore_errors=True)
    shutil.rmtree(settings.assets_dir / "guess-covers", ignore_errors=True)
    settings.uploads_dir.mkdir(parents=True, exist_ok=True)
    (settings.assets_dir / "guess-covers").mkdir(parents=True, exist_ok=True)
    yield
    (
        settings.preview_enabled,
        settings.preview_player_url,
        settings.preview_player_origin,
        settings.preview_renderer_url,
    ) = old_preview


@pytest.fixture
def client():
    with TestClient(app) as test_client:
        yield test_client


def archive_bytes(
    title: str = "Stored Song",
    *,
    include_readme: bool = True,
    track_name: str = "track.mp3",
    background_name: str = "bg.png",
    background: bytes = PNG_COVER,
    video_name: str | None = None,
) -> bytes:
    buffer = BytesIO()
    with ZipFile(buffer, "w", ZIP_DEFLATED) as archive:
        archive.writestr(
            "folder/maidata.txt",
            f"&title={title}\n&artist=Artist\n&lv_4=13\n&inote_4=(120){{1}},\n",
        )
        archive.writestr(f"folder/{background_name}", background)
        archive.writestr(f"folder/{track_name}", TRACK_MP3)
        if video_name:
            archive.writestr(f"folder/{video_name}", VIDEO_MP4)
        if include_readme:
            archive.writestr("folder/README.md", README_TEXT)
            archive.writestr("notes/extra.txt", EXTRA_TEXT)
    return buffer.getvalue()


def seven_zip_bytes(title: str = "Seven Song") -> bytes:
    import py7zr

    with TemporaryDirectory() as directory:
        path = Path(directory) / "chart.7z"
        with py7zr.SevenZipFile(path, "w") as archive:
            archive.writestr(
                f"&title={title}\n&artist=Artist\n&lv_4=13\n&inote_4=(120){{1}},\n",
                "folder/maidata.txt",
            )
            archive.writestr(PNG_COVER, "folder/bg.png")
            archive.writestr(TRACK_MP3, "folder/track.mp3")
            archive.writestr(VIDEO_MP4, "folder/pv.mp4")
            archive.writestr(README_TEXT, "folder/README.md")
        return path.read_bytes()


def zip_compress_types(payload: bytes) -> dict[str, int]:
    with ZipFile(BytesIO(payload)) as archive:
        return {info.filename: info.compress_type for info in archive.infolist()}


def register(client: TestClient, code: str) -> None:
    response = client.post(
        "/api/v1/auth/register",
        json={"user_code": code, "qq_id": code, "password": "secret123", "identity": "participant"},
    )
    assert response.status_code == 201, response.text


def login_admin(client: TestClient) -> None:
    response = client.post("/api/v1/auth/login", json={"user_code": "admin", "password": "change-me-please"})
    assert response.status_code == 200, response.text


def create_song(client: TestClient) -> int:
    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        user = db.scalar(select(User).where(User.user_code == "player"))
        song = Song(event_id=event.id, submitted_by_id=user.id, song_name="Candidate", artist="Artist", song_type="A")
        db.add(song)
        event.settings.phase_mode = "manual"
        event.settings.manual_phase = "submission_1"
        db.commit()
        return song.id


def upload_chart(client: TestClient, payload: bytes, name: str = "identity-name.zip"):
    song_id = create_song(client)
    response = client.post(
        "/api/v1/submissions",
        data={"song_id": song_id, "track": "normal"},
        files={"file": (name, payload, "application/zip")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def stored_members(storage_path: str) -> Path:
    return get_settings().data_dir / Path(storage_path).parent / "members"


def leftover_archives(prefix: Path) -> list[Path]:
    if not prefix.exists():
        return []
    return [path for path in prefix.rglob("*") if path.is_file() and path.suffix.lower() in {".zip", ".7z", ".rar"}]


def test_upload_stores_one_extracted_copy_with_original_names(client: TestClient):
    register(client, "owner")
    register(client, "player")
    payload = archive_bytes()
    created = upload_chart(client, payload)

    with SessionLocal() as db:
        row = db.get(Submission, created["id"])
        assert row is not None
        assert is_extracted_storage(row.storage_path)
        assert row.public_storage_path is None
        assert row.has_readme is True
        verify_extracted_chart(row.storage_path)
        members = stored_members(row.storage_path)
        assert (members / "folder" / "maidata.txt").is_file()
        assert (members / "folder" / "README.md").read_text() == README_TEXT
        assert (members / "notes" / "extra.txt").read_text() == EXTRA_TEXT
        preview = db.scalar(select(PreviewBundle).where(PreviewBundle.source_id == row.id))
        assert preview is not None and preview.status == "ready"
        assert preview.maidata_key and "/files/" in preview.maidata_key
        assert "/preview/" not in preview.maidata_key
        stored_root = get_settings().data_dir / f"events/{row.event_id}/submissions/{row.id}"
        assert not (stored_root / "source").exists()
        assert not (stored_root / "public").exists()
        assert not (get_settings().data_dir / f"events/{row.event_id}/preview").exists()
        assert leftover_archives(stored_root) == []


def test_owner_and_public_downloads_use_different_zip_names(client: TestClient):
    register(client, "owner")
    register(client, "player")
    created = upload_chart(client, archive_bytes(), "identity-name.zip")

    own = client.get(f"/api/v1/submissions/{created['id']}/download")
    assert own.status_code == 200, own.text
    with ZipFile(BytesIO(own.content)) as archive:
        names = set(archive.namelist())
        assert "folder/maidata.txt" in names
        assert "folder/README.md" in names
        assert "notes/extra.txt" in names
        assert archive.read("folder/README.md").decode() == README_TEXT

    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        event.settings.manual_phase = "guess"
        db.commit()
        chart_id = db.scalar(select(GuessChart.id).where(GuessChart.source_submission_id == created["id"]))
    public = client.get(f"/api/v1/guess-game/charts/{chart_id}/download")
    assert public.status_code == 200, public.text
    assert "identity-name" not in public.headers["content-disposition"]
    with ZipFile(BytesIO(public.content)) as archive:
        assert set(archive.namelist()) == {"maidata.txt", "track.mp3", "bg.png"}


def test_download_zips_store_media_without_recompression(client: TestClient):
    register(client, "owner")
    register(client, "player")
    created = upload_chart(client, archive_bytes(video_name="pv.mp4"), "identity-name.zip")

    own = client.get(f"/api/v1/submissions/{created['id']}/download")
    assert own.status_code == 200, own.text
    original_types = zip_compress_types(own.content)
    assert original_types["folder/track.mp3"] == ZIP_STORED
    assert original_types["folder/bg.png"] == ZIP_STORED
    assert original_types["folder/pv.mp4"] == ZIP_STORED
    assert original_types["folder/maidata.txt"] == ZIP_DEFLATED
    assert original_types["folder/README.md"] == ZIP_DEFLATED

    login_admin(client)
    batch = client.get(f"/api/v1/admin/submissions/download.zip?ids={created['id']}")
    assert batch.status_code == 200, batch.text
    with ZipFile(BytesIO(batch.content)) as outer:
        inner_name = next(name for name in outer.namelist() if name.endswith(".zip"))
        inner_types = zip_compress_types(outer.read(inner_name))
    assert inner_types["folder/track.mp3"] == ZIP_STORED
    assert inner_types["folder/bg.png"] == ZIP_STORED
    assert inner_types["folder/pv.mp4"] == ZIP_STORED
    assert inner_types["folder/maidata.txt"] == ZIP_DEFLATED

    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        event.settings.manual_phase = "guess"
        db.commit()
        chart_id = db.scalar(select(GuessChart.id).where(GuessChart.source_submission_id == created["id"]))
    public = client.get(f"/api/v1/guess-game/charts/{chart_id}/download")
    assert public.status_code == 200, public.text
    public_types = zip_compress_types(public.content)
    assert public_types["track.mp3"] == ZIP_STORED
    assert public_types["bg.png"] == ZIP_STORED
    assert public_types["pv.mp4"] == ZIP_STORED
    assert public_types["maidata.txt"] == ZIP_DEFLATED


def test_legacy_7z_original_download_stores_media_without_recompression(client: TestClient):
    settings = get_settings()
    payload = seven_zip_bytes()
    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        admin = db.scalar(select(User).where(User.user_code == "admin"))
        original_rel = f"events/{event.id}/submissions/legacy-7z/source/original.7z"
        original = settings.data_dir / original_rel
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_bytes(payload)
        submission = Submission(
            event_id=event.id,
            user_id=admin.id,
            source_song_id=None,
            source_kind="exhibition",
            track="exhibition",
            file_name="legacy-original.7z",
            storage_path=original_rel,
            file_size=len(payload),
        )
        db.add(submission)
        db.commit()
        submission_id = submission.id

    login_admin(client)
    own = client.get(f"/api/v1/submissions/{submission_id}/download")
    assert own.status_code == 200, own.text
    assert own.content[:2] == b"PK"
    original_types = zip_compress_types(own.content)
    assert original_types["folder/track.mp3"] == ZIP_STORED
    assert original_types["folder/bg.png"] == ZIP_STORED
    assert original_types["folder/pv.mp4"] == ZIP_STORED
    assert original_types["folder/maidata.txt"] == ZIP_DEFLATED
    assert original_types["folder/README.md"] == ZIP_DEFLATED

    batch = client.get(f"/api/v1/admin/submissions/download.zip?ids={submission_id}")
    assert batch.status_code == 200, batch.text
    with ZipFile(BytesIO(batch.content)) as outer:
        inner_name = next(name for name in outer.namelist() if name.endswith(".zip"))
        inner_types = zip_compress_types(outer.read(inner_name))
    assert inner_types["folder/track.mp3"] == ZIP_STORED
    assert inner_types["folder/bg.png"] == ZIP_STORED
    assert inner_types["folder/pv.mp4"] == ZIP_STORED


def test_preview_reads_stored_members_and_keeps_unsupported_background(client: TestClient):
    register(client, "owner")
    register(client, "player")
    created = upload_chart(client, archive_bytes(background_name="bg.webp", background=WEBP_COVER))

    with SessionLocal() as db:
        row = db.get(Submission, created["id"])
        members = stored_members(row.storage_path)
        assert (members / "folder" / "track.mp3").is_file()
        assert (members / "folder" / "bg.webp").is_file()
        preview = db.scalar(select(PreviewBundle).where(PreviewBundle.source_id == row.id))
        assert preview is not None
        assert preview.status == "unsupported"
        assert preview.maidata_key is None

    own = client.get(f"/api/v1/submissions/{created['id']}/download")
    with ZipFile(BytesIO(own.content)) as archive:
        assert "folder/track.mp3" in archive.namelist()
        assert "folder/bg.webp" in archive.namelist()

    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        event.settings.manual_phase = "guess"
        db.commit()
        chart_id = db.scalar(select(GuessChart.id).where(GuessChart.source_submission_id == created["id"]))
    public = client.get(f"/api/v1/guess-game/charts/{chart_id}/download")
    with ZipFile(BytesIO(public.content)) as archive:
        assert "bg.webp" in archive.namelist()


def test_replacement_and_deletion_remove_previous_extracted_files(client: TestClient):
    register(client, "owner")
    register(client, "player")
    created = upload_chart(client, archive_bytes("First"), "first.zip")
    with SessionLocal() as db:
        old_path = db.get(Submission, created["id"]).storage_path
        old_root = get_settings().data_dir / Path(old_path).parent

    replaced = client.post(
        f"/api/v1/submissions/{created['id']}/replace",
        data={"track": "normal"},
        files={"file": ("second.zip", archive_bytes("Second"), "application/zip")},
    )
    assert replaced.status_code == 200, replaced.text
    with SessionLocal() as db:
        row = db.get(Submission, created["id"])
        assert row.storage_path != old_path
        assert is_extracted_storage(row.storage_path)
        new_root = get_settings().data_dir / Path(row.storage_path).parent
    assert not any(path.is_file() for path in old_root.rglob("*"))
    assert any(path.is_file() for path in new_root.rglob("*"))

    deleted = client.delete(f"/api/v1/submissions/{created['id']}")
    assert deleted.status_code == 200, deleted.text
    assert not any(path.is_file() for path in new_root.rglob("*"))


def test_admin_import_stores_extracted_files(client: TestClient):
    login_admin(client)
    imported = client.post(
        "/api/v1/admin/guess-game/charts/import",
        files={"file": ("admin-source.zip", archive_bytes("Admin"), "application/zip")},
    )
    assert imported.status_code == 200, imported.text
    storage_path = imported.json()["charts"][0]["storage_path"]
    assert is_extracted_storage(storage_path)
    members = stored_members(storage_path)
    assert (members / "folder" / "README.md").is_file()
    assert leftover_archives(get_settings().data_dir / Path(storage_path).parent) == []

    with SessionLocal() as db:
        archive = db.scalar(select(AdminGuessArchive))
        preview = db.scalar(select(PreviewBundle).where(PreviewBundle.source_type == "admin_archive"))
        assert archive is not None and is_extracted_storage(archive.storage_path)
        assert preview is not None and preview.maidata_key and "/files/" in preview.maidata_key


def _seed_legacy_submission(*, corrupt: bool = False) -> dict[str, str | int]:
    settings = get_settings()
    payload = b"not-an-archive" if corrupt else archive_bytes("Legacy")
    with SessionLocal() as db:
        event = db.scalar(select(Event).where(Event.is_current.is_(True)))
        admin = db.scalar(select(User).where(User.user_code == "admin"))
        original_rel = f"events/{event.id}/submissions/legacy/source/original.zip"
        public_rel = f"events/{event.id}/submissions/legacy/public/public.zip"
        original = settings.data_dir / original_rel
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_bytes(payload)
        public = settings.data_dir / public_rel
        public.parent.mkdir(parents=True, exist_ok=True)
        public.write_bytes(b"public-package")
        preview_key = f"events/{event.id}/preview/submission/legacy/maidata.txt"
        preview_file = settings.data_dir / preview_key
        preview_file.parent.mkdir(parents=True, exist_ok=True)
        preview_file.write_text("preview-copy")
        submission = Submission(
            event_id=event.id,
            user_id=admin.id,
            source_song_id=None,
            source_kind="exhibition",
            track="exhibition",
            file_name="legacy-original.zip",
            storage_path=original_rel,
            public_storage_path=public_rel,
            public_file_size=14,
            public_package_status="ready",
            file_size=len(payload),
        )
        db.add(submission)
        db.flush()
        db.add(
            PreviewBundle(
                event_id=event.id,
                source_type="submission",
                source_id=submission.id,
                source_storage_path=original_rel,
                status="ready",
                maidata_key=preview_key,
            )
        )
        db.commit()
        return {
            "submission_id": submission.id,
            "original_rel": original_rel,
            "public_rel": public_rel,
            "preview_key": preview_key,
        }


def test_migration_deletes_legacy_sources_only_after_verification():
    seeded = _seed_legacy_submission()
    settings = get_settings()
    with SessionLocal() as db:
        dry = migrate_extracted_charts(db, dry_run=True)
        assert dry.migrated == 1
        row = db.get(Submission, seeded["submission_id"])
        assert row.storage_path == seeded["original_rel"]
    assert (settings.data_dir / seeded["original_rel"]).is_file()

    with SessionLocal() as db:
        result = migrate_extracted_charts(db)
        assert result.failed == 0
        assert result.migrated == 1
        row = db.get(Submission, seeded["submission_id"])
        assert is_extracted_storage(row.storage_path)
        verify_extracted_chart(row.storage_path)
        members = stored_members(row.storage_path)
        assert (members / "folder" / "README.md").is_file()
        preview = db.scalar(select(PreviewBundle).where(PreviewBundle.source_id == row.id))
        assert preview is not None and preview.maidata_key and "/files/" in preview.maidata_key
    assert not (settings.data_dir / seeded["original_rel"]).exists()
    assert not (settings.data_dir / seeded["public_rel"]).exists()
    assert not (settings.data_dir / seeded["preview_key"]).exists()

    with SessionLocal() as db:
        again = migrate_extracted_charts(db)
        assert again.already_extracted == 1
        assert again.failed == 0


def test_failed_migration_keeps_legacy_sources():
    seeded = _seed_legacy_submission(corrupt=True)
    settings = get_settings()
    with SessionLocal() as db:
        result = migrate_extracted_charts(db)
        assert result.failed == 1
        row = db.get(Submission, seeded["submission_id"])
        assert row.storage_path == seeded["original_rel"]
        assert row.public_storage_path == seeded["public_rel"]
    assert (settings.data_dir / seeded["original_rel"]).read_bytes() == b"not-an-archive"
    assert (settings.data_dir / seeded["public_rel"]).is_file()
    assert (settings.data_dir / seeded["preview_key"]).is_file()


def test_partial_extracted_storage_does_not_delete_sources():
    seeded = _seed_legacy_submission()
    settings = get_settings()
    with SessionLocal() as db:
        row = db.get(Submission, seeded["submission_id"])
        incomplete = f"events/{row.event_id}/submissions/{row.id}/files/partial/manifest.json"
        (settings.data_dir / incomplete).parent.mkdir(parents=True, exist_ok=True)
        (settings.data_dir / incomplete).write_text('{"schema":1,"original_file_name":"legacy-original.zip","members":[],"public_files":[]}')
        row.storage_path = incomplete
        db.commit()
        result = migrate_extracted_charts(db)
        assert result.failed == 1
        current = db.get(Submission, seeded["submission_id"])
        assert current.storage_path == incomplete
    assert (settings.data_dir / seeded["original_rel"]).is_file()
    assert (settings.data_dir / seeded["public_rel"]).is_file()
