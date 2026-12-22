import os
import shutil
import stat
import struct
import subprocess
import zlib
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

import pytest
from PIL import Image

from app.modules.guess_game.importer import (
    ArchiveParseError,
    extract_all_archive_members,
    parse_archive,
    prepare_archive,
)
from app.modules.guess_game.sevenzip import MISSING_SEVENZIP_ERROR, resolve_sevenzip_bin

FIXTURES = Path(__file__).parent / "fixtures"
TRACK_MP3 = (bytes.fromhex("FFFB9064") + bytes(413)) * 2
MAIDATA = "&title=SevenZip\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n"


def png_cover() -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (4, 4), "#2374d8").save(buffer, format="PNG")
    return buffer.getvalue()


PNG_COVER = png_cover()


def write_chart_zip(path: Path, *, extra: dict[str, bytes] | None = None) -> None:
    with ZipFile(path, "w", ZIP_DEFLATED) as archive:
        archive.writestr("folder/maidata.txt", MAIDATA)
        archive.writestr("folder/track.mp3", TRACK_MP3)
        archive.writestr("folder/bg.png", PNG_COVER)
        archive.writestr("folder/README.md", "notes")
        archive.writestr("notes/extra.txt", "keep me")
        for name, payload in (extra or {}).items():
            archive.writestr(name, payload)


def write_chart_7z(path: Path) -> None:
    source = path.parent / f"{path.stem}-src"
    (source / "folder").mkdir(parents=True)
    (source / "notes").mkdir()
    (source / "folder" / "maidata.txt").write_text(MAIDATA, encoding="utf-8")
    (source / "folder" / "track.mp3").write_bytes(TRACK_MP3)
    (source / "folder" / "bg.png").write_bytes(PNG_COVER)
    (source / "folder" / "README.md").write_text("notes", encoding="utf-8")
    (source / "notes" / "extra.txt").write_text("keep me", encoding="utf-8")
    subprocess.run(  # noqa: S603
        [_sevenzip(), "a", "-t7z", str(path), "folder", "notes"],
        cwd=source,
        check=True,
        capture_output=True,
        text=True,
    )


def _sevenzip() -> str:
    binary = shutil.which("7z")
    assert binary is not None
    return binary


def test_sevenzip_binary_is_required():
    assert resolve_sevenzip_bin() is not None


def test_resolve_sevenzip_prefers_usr_local_binary(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    local_bin = tmp_path / "local-7z"
    path_bin = tmp_path / "path-7z"
    local_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    path_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    local_bin.chmod(0o755)
    path_bin.chmod(0o755)
    monkeypatch.delenv("ZPPZ_7Z_BIN", raising=False)
    monkeypatch.setattr("app.modules.guess_game.sevenzip.shutil.which", lambda _name: str(path_bin))

    original_is_file = Path.is_file
    original_access = os.access

    def fake_is_file(self: Path) -> bool:
        if str(self) == "/usr/local/bin/7z":
            return True
        return original_is_file(self)

    def fake_access(path: str | os.PathLike[str], mode: int) -> bool:
        if str(path) == "/usr/local/bin/7z":
            return True
        return original_access(path, mode)

    monkeypatch.setattr(Path, "is_file", fake_is_file)
    monkeypatch.setattr("app.modules.guess_game.sevenzip.os.access", fake_access)
    monkeypatch.setattr(
        "app.modules.guess_game.sevenzip.Path",
        lambda value: local_bin if str(value) == "/usr/local/bin/7z" else Path(value),
    )

    assert resolve_sevenzip_bin() == local_bin


@pytest.mark.parametrize("kind", ["zip", "7z", "rar"])
def test_prepare_and_extract_zip_7z_rar_through_sevenzip(tmp_path: Path, kind: str):
    archive = tmp_path / f"chart.{kind}"
    if kind == "zip":
        write_chart_zip(archive)
    elif kind == "7z":
        write_chart_7z(archive)
    else:
        archive.write_bytes((FIXTURES / "chart.rar").read_bytes())

    prepared = prepare_archive(archive, tmp_path / f"out-{kind}")
    assert prepared.parsed.title in {"SevenZip", "Rar Song"}
    assert prepared.parsed.has_readme is True
    assert "folder/maidata.txt" in prepared.members
    assert "folder/README.md" in prepared.members
    assert prepared.members["folder/README.md"].read_text(encoding="utf-8") in {"notes", "submitter notes"}
    assert "notes/extra.txt" in prepared.members
    parsed = parse_archive(archive)
    assert parsed.has_readme is True
    extracted = extract_all_archive_members(archive, tmp_path / f"members-{kind}")
    assert extracted["folder/maidata.txt"].is_file()


def test_missing_sevenzip_fails_without_python_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    archive = tmp_path / "chart.zip"
    write_chart_zip(archive)
    monkeypatch.setattr("app.modules.guess_game.sevenzip.resolve_sevenzip_bin", lambda: None)
    with pytest.raises(ArchiveParseError, match="未安装 7z"):
        prepare_archive(archive, tmp_path / "out")
    with pytest.raises(ArchiveParseError, match="未安装 7z"):
        parse_archive(archive)
    assert MISSING_SEVENZIP_ERROR.startswith("服务器未安装 7z")


def test_rejects_zip_path_traversal_before_extract(tmp_path: Path):
    archive = tmp_path / "trav.zip"
    _write_raw_zip(archive, "../evil.txt", b"x")
    with pytest.raises(ArchiveParseError, match="不安全路径|绝对路径"):
        extract_all_archive_members(archive, tmp_path / "out")
    assert not (tmp_path / "evil.txt").exists()
    assert not (tmp_path / "out" / "members").exists() or not any((tmp_path / "out").rglob("evil.txt"))


def test_rejects_zip_absolute_member_path(tmp_path: Path):
    archive = tmp_path / "abs.zip"
    _write_raw_zip(archive, "/tmp/maidata.txt", MAIDATA.encode())
    with pytest.raises(ArchiveParseError, match="绝对路径|不安全路径"):
        parse_archive(archive)


def test_rejects_zip_symlink(tmp_path: Path):
    archive = tmp_path / "link.zip"
    info = ZipInfo("folder/link")
    info.create_system = 3
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    with ZipFile(archive, "w") as zipped:
        zipped.writestr("folder/maidata.txt", MAIDATA)
        zipped.writestr("folder/track.mp3", TRACK_MP3)
        zipped.writestr("folder/bg.png", PNG_COVER)
        zipped.writestr(info, "/tmp/outside")
    with pytest.raises(ArchiveParseError, match="symbolic links"):
        prepare_archive(archive, tmp_path / "out")


def test_rejects_rar_symlink(tmp_path: Path):
    archive = tmp_path / "link.rar"
    archive.write_bytes((FIXTURES / "symlink.rar").read_bytes())
    with pytest.raises(ArchiveParseError, match="symbolic links"):
        extract_all_archive_members(archive, tmp_path / "out")


def test_rejects_encrypted_zip_7z_and_rar(tmp_path: Path):
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "secret.txt").write_text("secret", encoding="utf-8")

    encrypted_zip = tmp_path / "enc.zip"
    subprocess.run(  # noqa: S603
        [_sevenzip(), "a", "-psecret", str(encrypted_zip), "secret.txt"],
        cwd=plain,
        check=True,
        capture_output=True,
    )
    encrypted_7z = tmp_path / "enc.7z"
    subprocess.run(  # noqa: S603
        [_sevenzip(), "a", "-psecret", "-mhe=on", str(encrypted_7z), "secret.txt"],
        cwd=plain,
        check=True,
        capture_output=True,
    )
    encrypted_rar = tmp_path / "enc.rar"
    encrypted_rar.write_bytes((FIXTURES / "encrypted.rar").read_bytes())

    for archive in (encrypted_zip, encrypted_7z, encrypted_rar):
        with pytest.raises(ArchiveParseError, match="加密"):
            extract_all_archive_members(archive, tmp_path / f"out-{archive.suffix}")


def test_rejects_high_compression_ratio(tmp_path: Path):
    archive = tmp_path / "bomb.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED) as zipped:
        zipped.writestr("folder/maidata.txt", "a" * 50_000)
        zipped.writestr("folder/track.mp3", TRACK_MP3)
        zipped.writestr("folder/bg.png", PNG_COVER)
    with pytest.raises(ArchiveParseError, match="压缩倍率过高"):
        parse_archive(archive)


def test_rejects_oversized_maidata(tmp_path: Path):
    archive = tmp_path / "huge-maidata.zip"
    with ZipFile(archive, "w", ZIP_STORED) as zipped:
        zipped.writestr("maidata.txt", b"a" * (1024 * 1024 + 8))
        zipped.writestr("track.mp3", TRACK_MP3)
        zipped.writestr("bg.png", PNG_COVER)
    with pytest.raises(ArchiveParseError, match="大小超出限制"):
        prepare_archive(archive, tmp_path / "out")


def test_backslash_zip_member_names_are_preserved_for_parse(tmp_path: Path):
    path = tmp_path / "backslash-members.zip"
    buffer = BytesIO()
    with ZipFile(buffer, "w", ZIP_DEFLATED) as archive:
        archive.writestr("nested/maidata.txt", MAIDATA)
        archive.writestr("nested/track.mp3", TRACK_MP3)
        archive.writestr("nested/bg.png", PNG_COVER)
    path.write_bytes(buffer.getvalue().replace(b"nested/", b"nested\\"))
    parsed = parse_archive(path)
    assert [item.member_name for item in parsed.public_files] == [
        "nested\\maidata.txt",
        "nested\\track.mp3",
        "nested\\bg.png",
    ]
    members = extract_all_archive_members(path, tmp_path / "out")
    assert "nested/maidata.txt" in members
    assert members["nested/maidata.txt"].read_text(encoding="utf-8") == MAIDATA


def _write_raw_zip(path: Path, member_name: str, payload: bytes) -> None:
    name_bytes = member_name.encode("utf-8")
    crc = _crc32(payload)
    header = bytearray()
    header.extend(b"PK\x03\x04")
    header.extend(struct.pack("<HHHHHIIIHH", 20, 0, 0, 0, 0, crc, len(payload), len(payload), len(name_bytes), 0))
    header.extend(name_bytes)
    header.extend(payload)
    central = bytearray()
    central.extend(b"PK\x01\x02")
    central.extend(
        struct.pack(
            "<HHHHHHIIIHHHHHII",
            20,
            20,
            0,
            0,
            0,
            0,
            crc,
            len(payload),
            len(payload),
            len(name_bytes),
            0,
            0,
            0,
            0,
            0,
            0,
        )
    )
    central.extend(name_bytes)
    end = bytearray()
    end.extend(b"PK\x05\x06")
    end.extend(struct.pack("<HHHHIIH", 0, 0, 1, 1, len(central), len(header), 0))
    path.write_bytes(bytes(header) + bytes(central) + bytes(end))


def _crc32(payload: bytes) -> int:
    return zlib.crc32(payload) & 0xFFFFFFFF


def test_extract_does_not_require_rust_validator(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    archive = tmp_path / "chart.zip"
    write_chart_zip(archive)
    monkeypatch.setenv("ZPPZ_CHART_VALIDATE_BIN", str(tmp_path / "missing-validator"))
    prepared = prepare_archive(archive, tmp_path / "out")
    assert prepared.members["folder/maidata.txt"].is_file()
    assert os.environ["ZPPZ_CHART_VALIDATE_BIN"].endswith("missing-validator")
