"""List and extract chart archives with the external 7-Zip program."""

from __future__ import annotations

import logging
import os
import shutil
import signal
import subprocess
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

logger = logging.getLogger(__name__)

MISSING_SEVENZIP_ERROR = "服务器未安装 7z，无法解压 zip、7z 或 rar 压缩包"
DEFAULT_TIMEOUT_SECONDS = 5 * 60


@dataclass(frozen=True)
class ListedMember:
    listed_name: str
    name: str
    uncompressed: int
    compressed: int
    encrypted: bool
    symlink: bool
    is_directory: bool


def resolve_sevenzip_bin() -> Path | None:
    """Return the 7z executable when it is installed."""
    configured = os.getenv("ZPPZ_7Z_BIN", "").strip()
    candidates: list[Path] = []
    if configured:
        candidates.append(Path(configured))
    # Fedora's distro 7z cannot extract rar. Deploy installs a rar-capable
    # official build at /usr/local/bin/7z, which must win over /usr/bin/7z.
    candidates.append(Path("/usr/local/bin/7z"))
    which = shutil.which("7z")
    if which:
        candidates.append(Path(which))
    for candidate in candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    return None


def require_sevenzip_bin() -> Path:
    binary = resolve_sevenzip_bin()
    if binary is None:
        raise RuntimeError(MISSING_SEVENZIP_ERROR)
    return binary


def list_archive_members(path: Path, *, timeout_seconds: int | None = None) -> list[ListedMember]:
    """Return file members from ``7z l -slt`` without extracting the archive."""
    completed = _run_sevenzip(
        ["l", "-slt", "-p-", "-y", "-sccUTF-8", str(path)],
        timeout_seconds=timeout_seconds,
    )
    output = f"{completed.stdout}\n{completed.stderr}"
    if _looks_encrypted(output) and completed.returncode != 0:
        raise ValueError("不支持加密压缩包")
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "7z 无法读取压缩包").strip()
        raise ValueError(detail)
    members = _parse_technical_listing(completed.stdout)
    if any(member.encrypted for member in members):
        raise ValueError("不支持加密压缩包")
    return members


def extract_listed_members(
    path: Path,
    members: list[ListedMember],
    destination: Path,
    *,
    max_member_bytes: int,
    timeout_seconds: int | None = None,
) -> dict[str, Path]:
    """Extract validated members into ``destination/members`` using original relative names."""
    destination.mkdir(parents=True, exist_ok=True)
    extracted: dict[str, Path] = {}
    with TemporaryDirectory(prefix="zppz-7z-extract-") as temporary_dir:
        raw_root = Path(temporary_dir)
        completed = _run_sevenzip(
            ["x", str(path), f"-o{raw_root}", "-p-", "-y", "-sccUTF-8"],
            timeout_seconds=timeout_seconds,
        )
        output = f"{completed.stdout}\n{completed.stderr}"
        if _looks_encrypted(output):
            raise ValueError("不支持加密压缩包")
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "7z 解压失败").strip()
            raise ValueError(detail)
        _reject_unsafe_extracted_tree(raw_root)
        for member in members:
            source = _locate_extracted_member(raw_root, member)
            if source.is_symlink() or not source.is_file():
                raise ValueError("archive cannot contain symbolic links")
            size = source.stat().st_size
            if size > max_member_bytes or (member.uncompressed and size > member.uncompressed):
                raise ValueError(f"{PurePosixPath(member.name).name} 大小超出限制")
            target = destination / "members" / Path(*PurePosixPath(member.name).parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            _copy_file(source, target, max_bytes=max_member_bytes, label=member.name)
            extracted[member.name] = target
    return extracted


def _run_sevenzip(arguments: list[str], *, timeout_seconds: int | None) -> subprocess.CompletedProcess[str]:
    binary = require_sevenzip_bin()
    limit = timeout_seconds
    if limit is None:
        limit = int(os.getenv("SUBMISSION_VALIDATION_TIMEOUT_SECONDS", str(DEFAULT_TIMEOUT_SECONDS)))
    command = [str(binary), *arguments]
    try:
        return subprocess.run(  # noqa: S603
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=limit,
            start_new_session=True,
        )
    except subprocess.TimeoutExpired as exc:
        _kill_process_group(exc)
        raise TimeoutError(f"谱面校验超时（超过 {limit} 秒），请检查压缩包后重新上传") from exc
    except OSError as exc:
        raise RuntimeError(f"无法启动 7z: {exc}") from exc


def _parse_technical_listing(stdout: str) -> list[ListedMember]:
    members: list[ListedMember] = []
    current: dict[str, str] = {}
    in_members = False
    for raw_line in stdout.splitlines():
        line = raw_line.rstrip("\n")
        if line.strip() == "----------":
            in_members = True
            continue
        if not in_members:
            if line.startswith("Encrypted = +"):
                raise ValueError("不支持加密压缩包")
            continue
        if not line.strip():
            member = _listed_member_from_fields(current)
            if member is not None:
                members.append(member)
            current = {}
            continue
        if " = " in line:
            key, value = line.split(" = ", 1)
            current[key] = value
    member = _listed_member_from_fields(current)
    if member is not None:
        members.append(member)
    return members


def _listed_member_from_fields(fields: dict[str, str]) -> ListedMember | None:
    listed_name = fields.get("Path", "").strip()
    if not listed_name:
        return None
    attributes = fields.get("Attributes", "")
    is_directory = fields.get("Folder", "").strip() == "+" or _attributes_indicate_directory(attributes)
    symlink = _fields_indicate_symlink(fields)
    uncompressed = _parse_size(fields.get("Size"))
    packed_raw = fields.get("Packed Size", "").strip()
    compressed = _parse_size(packed_raw) if packed_raw else 0
    return ListedMember(
        listed_name=listed_name,
        name=listed_name,
        uncompressed=uncompressed,
        compressed=compressed,
        encrypted=fields.get("Encrypted", "").strip() == "+",
        symlink=symlink,
        is_directory=is_directory,
    )


def _fields_indicate_symlink(fields: dict[str, str]) -> bool:
    if fields.get("Symbolic Link", "").strip():
        return True
    if fields.get("Hard Link", "").strip() or fields.get("Copy Link", "").strip():
        return True
    return _attributes_indicate_symlink(fields.get("Attributes", ""))


def _attributes_indicate_symlink(attributes: str) -> bool:
    for token in attributes.strip().split():
        if token.startswith("l") and (len(token) == 1 or token[1] in {"r", "w", "x", "-"}):
            return True
    return False


def _attributes_indicate_directory(attributes: str) -> bool:
    tokens = attributes.strip().split()
    if not tokens:
        return False
    if tokens[0] in {"D", "D."}:
        return True
    return any(token.startswith("d") and (len(token) == 1 or token[1] in {"r", "w", "x", "-"}) for token in tokens)


def _parse_size(value: str | None) -> int:
    text = (value or "").strip()
    if not text:
        return 0
    try:
        size = int(text)
    except ValueError:
        return 0
    return max(size, 0)


def _looks_encrypted(output: str) -> bool:
    lowered = output.casefold()
    return (
        "wrong password" in lowered
        or "cannot open encrypted archive" in lowered
        or "encrypted archive" in lowered
        or "enter password" in lowered
    )


def _reject_unsafe_extracted_tree(root: Path) -> None:
    resolved_root = root.resolve()
    for current, dirnames, filenames in os.walk(root, followlinks=False):
        current_path = Path(current)
        for name in [*dirnames, *filenames]:
            path = current_path / name
            if path.is_symlink():
                raise ValueError("archive cannot contain symbolic links")
            try:
                path.resolve().relative_to(resolved_root)
            except ValueError as exc:
                raise ValueError("压缩包包含不安全路径") from exc


def _locate_extracted_member(root: Path, member: ListedMember) -> Path:
    normalized_parts = PurePosixPath(member.name).parts
    candidates = [
        root.joinpath(*normalized_parts),
        root / member.listed_name,
        root / member.listed_name.replace("\\", "/"),
        root / member.listed_name.replace("/", "\\"),
    ]
    seen: set[Path] = set()
    for candidate in candidates:
        if candidate in seen:
            continue
        seen.add(candidate)
        if candidate.is_symlink() or candidate.is_file():
            return candidate
    raise ValueError(f"压缩包无法读取 {PurePosixPath(member.name).name}")


def _copy_file(source: Path, destination: Path, *, max_bytes: int, label: str) -> None:
    written = 0
    with source.open("rb") as input_file, destination.open("wb") as output_file:
        while chunk := input_file.read(1024 * 1024):
            written += len(chunk)
            if written > max_bytes:
                raise ValueError(f"{PurePosixPath(label).name} 大小超出限制")
            output_file.write(chunk)


def _kill_process_group(exc: subprocess.TimeoutExpired) -> None:
    process = getattr(exc, "process", None)
    if process is None or process.pid is None:
        return
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            process.kill()
        except (ProcessLookupError, PermissionError, OSError):
            logger.warning("failed to kill timed-out 7z pid=%s", process.pid, exc_info=True)
