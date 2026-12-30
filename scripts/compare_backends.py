#!/usr/bin/env python3
"""Compare the Python and Bun backends on freshly prepared local databases.

The production database is never copied. Cosmetic header and ZIP-header
differences are ignored; status, bodies, selected headers, ZIP members, and
database side effects are compared.

  PYTHONPATH=/path/to/python/deps python3 scripts/compare_backends.py
  python3 scripts/compare_backends.py --self-check
  python3 scripts/compare_backends.py --media-only
"""

from __future__ import annotations

import argparse
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
BACKEND_TS = ROOT / "backend-ts"
FIXTURE_CBR = BACKEND_TS / "tests" / "fixtures" / "valid-cbr.mp3"
SECRET = "compare-local-secret-key"
WEBHOOK = "compare-local-webhook-key"
ADMIN_PASSWORD = "change-me-please"
SKIP_JSON_KEYS = {"created_at", "updated_at", "expires_at", "server_time", "token", "occurred_at"}
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082"
)
DAMAGED_MP3 = bytes.fromhex("FFFB9064") + b"\x00" * 413


def bun_bin() -> str:
    found = shutil.which("bun")
    if found:
        return found
    fallback = Path("/tmp/bun-linux-x64/bun")
    if fallback.exists():
        return str(fallback)
    raise SystemExit("bun is not on PATH")


def python_bin() -> str:
    venv = BACKEND / ".venv" / "bin" / "python"
    if venv.exists():
        return str(venv)
    return sys.executable


def python_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    paths = [str(BACKEND)]
    pylibs = Path("/tmp/pylibs")
    if pylibs.is_dir():
        paths.append(str(pylibs))
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = os.pathsep.join(paths + ([existing] if existing else []))
    if extra:
        env.update(extra)
    return env


def env_for(data_dir: Path, port: int) -> dict[str, str]:
    env = python_env(
        {
            "DATA_DIR": str(data_dir),
            "DATABASE_URL": f"sqlite:///{data_dir / 'zppz_v2.db'}",
            "SECRET_KEY": SECRET,
            "WEBHOOK_SIGNING_MASTER_KEY": WEBHOOK,
            "ADMIN_SEED_CODE": "admin",
            "ADMIN_SEED_PASSWORD": ADMIN_PASSWORD,
            "PREVIEW_ENABLED": "true",
            "PREVIEW_PLAYER_URL": "http://127.0.0.1:4173/sdk/index.mjs",
            "PREVIEW_PLAYER_ORIGIN": "http://127.0.0.1:4173",
            "OBJECT_STORAGE_BACKEND": "local",
            "PORT": str(port),
            "HOST": "127.0.0.1",
        }
    )
    env["PATH"] = str(Path(bun_bin()).parent) + os.pathsep + env.get("PATH", "")
    return env


def prepare_python(data_dir: Path) -> None:
    if data_dir.exists():
        shutil.rmtree(data_dir)
    data_dir.mkdir(parents=True)
    subprocess.run(
        [python_bin(), "-m", "app.prepare"],
        cwd=BACKEND,
        env=env_for(data_dir, 8000),
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def baseline_bun(data_dir: Path) -> None:
    subprocess.run(
        [
            bun_bin(),
            "-e",
            "import { openDatabase } from './src/db/client.ts'; import { migrate } from './src/db/migrate.ts'; const db = openDatabase(); migrate(db); db.close();",
        ],
        cwd=BACKEND_TS,
        env=env_for(data_dir, 8000),
        check=True,
        stdout=subprocess.DEVNULL,
    )


def request(port: int, method: str, path: str, *, body: bytes | None = None, headers: dict[str, str] | None = None, cookie: str | None = None):
    hdrs = dict(headers or {})
    if cookie:
        hdrs["Cookie"] = cookie
    req = Request(f"http://127.0.0.1:{port}{path}", data=body, headers=hdrs, method=method)
    try:
        with urlopen(req, timeout=30) as response:
            return response.status, {key.lower(): value for key, value in response.headers.items()}, response.read()
    except HTTPError as exc:
        return exc.code, {key.lower(): value for key, value in exc.headers.items()}, exc.read()


def wait_health(port: int, timeout: float = 25) -> None:
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            status, _, body = request(port, "GET", "/health")
            if status == 200:
                return
            last = f"{status} {body!r}"
        except Exception as exc:  # noqa: BLE001
            last = str(exc)
        time.sleep(0.2)
    raise RuntimeError(f"server on {port} did not become healthy: {last}")


def json_body(raw: bytes):
    if not raw:
        return None
    try:
        return json.loads(raw.decode())
    except json.JSONDecodeError:
        return raw.decode(errors="replace")


def cookie_from(headers: dict[str, str]) -> str:
    raw = headers.get("set-cookie") or ""
    return raw.split(";", 1)[0]


def content_type(headers: dict[str, str]) -> str:
    return (headers.get("content-type") or "").split(";")[0].strip().lower()


def login(port: int, user_code: str, password: str) -> str:
    status, headers, body = request(
        port,
        "POST",
        "/api/v1/auth/login",
        body=json.dumps({"user_code": user_code, "password": password}).encode(),
        headers={"Content-Type": "application/json"},
    )
    if status != 200:
        raise RuntimeError(f"login failed on {port}: {status} {body!r}")
    return cookie_from(headers)


def set_phase(port: int, cookie: str, phase: str) -> None:
    status, _, body = request(
        port,
        "PUT",
        "/api/v1/admin/event/phases",
        body=json.dumps({"phases": [], "phase_mode": "manual", "manual_phase": phase}).encode(),
        headers={"Content-Type": "application/json"},
        cookie=cookie,
    )
    if status != 200:
        raise RuntimeError(f"phase {phase} failed on {port}: {status} {body!r}")


def chart_zip(audio: bytes, maidata: str = "&title=Compare\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n") -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("nested/maidata.txt", maidata)
        archive.writestr("nested/bg.png", PNG)
        archive.writestr("nested/track.mp3", audio)
    return buffer.getvalue()


def multipart(fields: dict[str, str], file_field: str, filename: str, content: bytes, content_type_value: str) -> tuple[bytes, str]:
    boundary = "----zppzcompare"
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())
    chunks.append(
        (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {content_type_value}\r\n\r\n"
        ).encode()
        + content
        + b"\r\n"
    )
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def normalize(value):
    if isinstance(value, dict):
        return {key: normalize(item) for key, item in value.items() if key not in SKIP_JSON_KEYS}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    return value


def zip_members(raw: bytes) -> list[dict]:
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        members = []
        for info in archive.infolist():
            if info.is_dir():
                continue
            members.append(
                {
                    "name": info.filename,
                    "compress_type": info.compress_type,
                    "content": archive.read(info).hex(),
                }
            )
        return members


def db_snapshot(db_path: Path) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    users = [
        dict(row)
        for row in conn.execute(
            "SELECT user_code, identity, is_active, substr(password_hash, 1, 12) AS hash_prefix FROM users ORDER BY user_code"
        )
    ]
    songs = [dict(row) for row in conn.execute("SELECT song_name, artist, song_type, remark FROM songs ORDER BY id")]
    submissions = [
        dict(row)
        for row in conn.execute(
            "SELECT track, file_name, review_status, track_duration_seconds FROM submissions ORDER BY id"
        )
    ]
    sessions = conn.execute("SELECT COUNT(*) AS n FROM user_sessions").fetchone()["n"]
    events = [dict(row) for row in conn.execute("SELECT topic, payload_json FROM domain_events ORDER BY id")]
    jobs = [dict(row) for row in conn.execute("SELECT job_type, status, stage FROM submission_processing_jobs ORDER BY id")]
    conn.close()
    return {
        "users": users,
        "songs": songs,
        "submissions": submissions,
        "sessions": sessions,
        "domain_events": events,
        "jobs": jobs,
    }


def start(command: list[str], cwd: Path, env: dict[str, str], log: Path) -> subprocess.Popen:
    handle = log.open("w")
    return subprocess.Popen(command, cwd=cwd, env=env, stdout=handle, stderr=subprocess.STDOUT)


def stop(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def python_server(port: int) -> list[str]:
    return [python_bin(), "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port), "--no-proxy-headers"]


def bun_server() -> list[str]:
    return [bun_bin(), "src/server.ts"]


def compare_pair(left_port: int, right_port: int, left_name: str, right_name: str) -> dict:
    diffs = []
    checks = []

    def check(name: str, left, right) -> None:
        checks.append(name)
        if left != right:
            diffs.append({"name": name, left_name: left, right_name: right})

    for path in ["/health", "/api/v1/events/current", "/api/v1/bootstrap", "/api/v1/does-not-exist"]:
        left = request(left_port, "GET", path)
        right = request(right_port, "GET", path)
        check(f"GET {path} status", left[0], right[0])
        check(f"GET {path} content-type", content_type(left[1]), content_type(right[1]))
        check(f"GET {path} body", normalize(json_body(left[2])), normalize(json_body(right[2])))

    bad_left = request(left_port, "POST", "/api/v1/auth/login", body=b"{", headers={"Content-Type": "application/json"})
    bad_right = request(right_port, "POST", "/api/v1/auth/login", body=b"{", headers={"Content-Type": "application/json"})
    check("invalid JSON", [bad_left[0], json_body(bad_left[2])], [bad_right[0], json_body(bad_right[2])])

    left_admin = login(left_port, "admin", ADMIN_PASSWORD)
    right_admin = login(right_port, "admin", ADMIN_PASSWORD)
    page_left = request(left_port, "GET", "/api/v1/admin/submissions?limit=0", cookie=left_admin)
    page_right = request(right_port, "GET", "/api/v1/admin/submissions?limit=0", cookie=right_admin)
    check("pagination 422", [page_left[0], json_body(page_left[2])], [page_right[0], json_body(page_right[2])])

    for port, cookie in ((left_port, left_admin), (right_port, right_admin)):
        status, _, body = request(
            port,
            "POST",
            "/api/v1/auth/register",
            body=json.dumps(
                {"user_code": "compare-player", "qq_id": "20001", "password": "secret123", "identity": "participant"}
            ).encode(),
            headers={"Content-Type": "application/json"},
        )
        if status != 201:
            raise RuntimeError(f"register failed on {port}: {status} {body!r}")
        set_phase(port, cookie, "registration")

    left_player = login(left_port, "compare-player", "secret123")
    right_player = login(right_port, "compare-player", "secret123")
    song_payload = json.dumps(
        {"song_name": "Compare Song", "artist": "Compare Artist", "song_type": "A", "remark": "quoted, comma"}
    ).encode()
    left_song = request(
        left_port, "POST", "/api/v1/song-pool/me", body=song_payload, headers={"Content-Type": "application/json"}, cookie=left_player
    )
    right_song = request(
        right_port, "POST", "/api/v1/song-pool/me", body=song_payload, headers={"Content-Type": "application/json"}, cookie=right_player
    )
    check("song create status", left_song[0], right_song[0])
    check("song create body", normalize(json_body(left_song[2])), normalize(json_body(right_song[2])))

    left_pool = request(left_port, "GET", "/api/v1/song-pool/me", cookie=left_player)
    right_pool = request(right_port, "GET", "/api/v1/song-pool/me", cookie=right_player)
    check("song pool", normalize(json_body(left_pool[2])), normalize(json_body(right_pool[2])))

    csv_left = request(left_port, "GET", "/api/v1/admin/song-pool/export.csv", cookie=left_admin)
    csv_right = request(right_port, "GET", "/api/v1/admin/song-pool/export.csv", cookie=right_admin)
    check("csv export status", csv_left[0], csv_right[0])
    check("csv export bytes", csv_left[2], csv_right[2])

    set_phase(left_port, left_admin, "submission_1")
    set_phase(right_port, right_admin, "submission_1")

    damaged = chart_zip(DAMAGED_MP3)
    left_song_id = json_body(left_song[2])["id"]
    right_song_id = json_body(right_song[2])["id"]
    body, content_type_value = multipart({"song_id": str(left_song_id), "track": "normal"}, "file", "damaged.zip", damaged, "application/zip")
    bad_up_left = request(left_port, "POST", "/api/v1/submissions", body=body, headers={"Content-Type": content_type_value}, cookie=left_player)
    body, content_type_value = multipart({"song_id": str(right_song_id), "track": "normal"}, "file", "damaged.zip", damaged, "application/zip")
    bad_up_right = request(right_port, "POST", "/api/v1/submissions", body=body, headers={"Content-Type": content_type_value}, cookie=right_player)
    check("damaged audio status", bad_up_left[0], bad_up_right[0])
    check("damaged audio body", json_body(bad_up_left[2]), json_body(bad_up_right[2]))

    valid_audio = FIXTURE_CBR.read_bytes()
    archive = chart_zip(valid_audio)
    body, content_type_value = multipart({"song_id": str(left_song_id), "track": "normal"}, "file", "chart.zip", archive, "application/zip")
    up_left = request(left_port, "POST", "/api/v1/submissions", body=body, headers={"Content-Type": content_type_value}, cookie=left_player)
    body, content_type_value = multipart({"song_id": str(right_song_id), "track": "normal"}, "file", "chart.zip", archive, "application/zip")
    up_right = request(right_port, "POST", "/api/v1/submissions", body=body, headers={"Content-Type": content_type_value}, cookie=right_player)
    check("multipart upload status", up_left[0], up_right[0])
    left_sub = json_body(up_left[2])
    right_sub = json_body(up_right[2])
    if isinstance(left_sub, dict) and isinstance(right_sub, dict):
        fields = ("file_name", "track", "review_status", "track_duration_seconds")
        check("multipart upload fields", {key: left_sub.get(key) for key in fields}, {key: right_sub.get(key) for key in fields})
        dl_left = request(left_port, "GET", f"/api/v1/submissions/{left_sub['id']}/download", cookie=left_player)
        dl_right = request(right_port, "GET", f"/api/v1/submissions/{right_sub['id']}/download", cookie=right_player)
        check("download status", dl_left[0], dl_right[0])
        if dl_left[0] == 200 and dl_right[0] == 200:
            check("download zip members", zip_members(dl_left[2]), zip_members(dl_right[2]))
        prev_left = wait_preview(left_port, left_sub["id"], left_player)
        prev_right = wait_preview(right_port, right_sub["id"], right_player)
        check("preview manifest status", prev_left[0], prev_right[0])
        if prev_left[0] == 200 and prev_right[0] == 200:
            left_manifest = json_body(prev_left[2])
            right_manifest = json_body(prev_right[2])
            check(
                "preview manifest keys",
                sorted(left_manifest) if isinstance(left_manifest, dict) else left_manifest,
                sorted(right_manifest) if isinstance(right_manifest, dict) else right_manifest,
            )
    else:
        diffs.append({"name": "multipart upload body", left_name: left_sub, right_name: right_sub})

    return {"checks": checks, "diffs": diffs, "upload": {left_name: left_sub, right_name: right_sub}}


def wait_preview(port: int, submission_id: int, cookie: str, timeout: float = 20):
    deadline = time.time() + timeout
    last = (0, {}, b"")
    while time.time() < deadline:
        last = request(port, "GET", f"/api/v1/submissions/{submission_id}/preview-manifest", cookie=cookie)
        body = json_body(last[2])
        if last[0] != 200:
            return last
        if isinstance(body, dict) and body.get("status") not in {"processing", None}:
            return last
        if isinstance(body, dict) and "assets" in body and body.get("status") != "processing":
            return last
        time.sleep(0.3)
    return last


def run_http(work: Path, *, self_check: bool, left_port: int, right_port: int) -> dict:
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)
    seed = work / "seed"
    prepare_python(seed)
    left_dir = work / "left"
    right_dir = work / "right"
    shutil.copytree(seed, left_dir)
    shutil.copytree(seed, right_dir)
    if not self_check:
        baseline_bun(right_dir)

    left_cmd = python_server(left_port)
    right_cmd = python_server(right_port) if self_check else bun_server()
    left_cwd = BACKEND
    right_cwd = BACKEND if self_check else BACKEND_TS
    procs = [
        start(left_cmd, left_cwd, env_for(left_dir, left_port), work / "left-api.log"),
        start(right_cmd, right_cwd, env_for(right_dir, right_port), work / "right-api.log"),
        start([python_bin(), "-m", "app.worker"], BACKEND, env_for(left_dir, left_port), work / "left-worker.log"),
        start([python_bin(), "-m", "app.webhook_worker"], BACKEND, env_for(left_dir, left_port), work / "left-webhook.log"),
    ]
    if self_check:
        procs.append(start([python_bin(), "-m", "app.worker"], BACKEND, env_for(right_dir, right_port), work / "right-worker.log"))
        procs.append(start([python_bin(), "-m", "app.webhook_worker"], BACKEND, env_for(right_dir, right_port), work / "right-webhook.log"))
    else:
        procs.append(start([bun_bin(), "src/workers/submissionWorker.ts"], BACKEND_TS, env_for(right_dir, right_port), work / "right-worker.log"))
        procs.append(start([bun_bin(), "src/workers/webhookWorker.ts"], BACKEND_TS, env_for(right_dir, right_port), work / "right-webhook.log"))

    left_name = "python"
    right_name = "python-b" if self_check else "bun"
    report: dict = {"mode": "self-check" if self_check else "python-bun"}
    try:
        wait_health(left_port)
        wait_health(right_port)
        time.sleep(0.5)
        report["comparison"] = compare_pair(left_port, right_port, left_name, right_name)
        report["left_db"] = db_snapshot(left_dir / "zppz_v2.db")
        report["right_db"] = db_snapshot(right_dir / "zppz_v2.db")
        report["db_equal"] = {
            key: report["left_db"][key] == report["right_db"][key]
            for key in ("users", "songs", "submissions", "sessions", "domain_events", "jobs")
        }
        if report["left_db"] != report["right_db"]:
            report["comparison"]["diffs"].append(
                {"name": "database snapshot", left_name: report["left_db"], right_name: report["right_db"]}
            )
    finally:
        for proc in procs:
            stop(proc)
    return report


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None


def run_ffmpeg(args: list[str]) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", *args], check=True)


def write_media_fixtures(directory: Path) -> dict[str, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    fixtures: dict[str, Path] = {}
    if FIXTURE_CBR.exists():
        dest = directory / "valid-cbr.mp3"
        shutil.copyfile(FIXTURE_CBR, dest)
        fixtures["valid-cbr.mp3"] = dest
    if ffmpeg_available():
        cbr = directory / "generated-cbr.mp3"
        vbr = directory / "generated-vbr.mp3"
        vorbis = directory / "generated-vorbis.ogg"
        opus = directory / "generated-opus.ogg"
        run_ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", "-b:a", "128k", str(cbr)])
        run_ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", "-q:a", "4", str(vbr)])
        run_ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libvorbis", str(vorbis)])
        run_ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libopus", str(opus)])
        fixtures.update(
            {
                "generated-cbr.mp3": cbr,
                "generated-vbr.mp3": vbr,
                "generated-vorbis.ogg": vorbis,
                "generated-opus.ogg": opus,
            }
        )
        truncated_mp3 = directory / "truncated.mp3"
        truncated_mp3.write_bytes(cbr.read_bytes()[: max(64, cbr.stat().st_size // 3)])
        fixtures["truncated.mp3"] = truncated_mp3
        truncated_ogg = directory / "truncated.ogg"
        truncated_ogg.write_bytes(vorbis.read_bytes()[: max(64, vorbis.stat().st_size // 3)])
        fixtures["truncated.ogg"] = truncated_ogg
    damaged = directory / "damaged.mp3"
    damaged.write_bytes(DAMAGED_MP3)
    fixtures["damaged.mp3"] = damaged
    empty = directory / "empty.mp3"
    empty.write_bytes(b"")
    fixtures["empty.mp3"] = empty
    return fixtures


def maidata_cases() -> list[tuple[str, bytes]]:
    utf8 = (
        "&title=Demo\n"
        "&artist=Artist\n"
        "&des=Designer\n"
        "&lv_4=13\n"
        "&inote_4=A1fh[4:1],,,,\n"
        "&lv_5=14\n"
        "&inote_5=1-5[5:1],,,,\n"
    )
    crlf = utf8.replace("\n", "\r\n")
    leading = "&title=Lead\n&artist=A\n&lv_4=12\n&inote_4=\n1h[7:1],,,,\n"
    empty = "&title=Empty\n&artist=A\n&lv_4=12\n&inote_4=\n&lv_5=13\n&inote_5=(120){1},\n"
    invalid = "&title=Bad\n&artist=A\n&lv_4=12\n&inote_4=not a chart\n"
    touch = "&title=Touch\n&artist=A\n&lv_4=12\n&inote_4=A1fh[4:1],,,,\nE\n"
    cases = [
        ("utf8", utf8.encode("utf-8")),
        ("utf8-sig", b"\xef\xbb\xbf" + utf8.encode("utf-8")),
        ("crlf", crlf.encode("utf-8")),
        ("leading-newline", leading.encode("utf-8")),
        ("empty-inote", empty.encode("utf-8")),
        ("invalid-inote", invalid.encode("utf-8")),
        ("touch-hold", touch.encode("utf-8")),
        ("no-trailing-e", "&title=NoE\n&artist=A\n&lv_4=12\n&inote_4=(120){4}1,2,3,4,\n".encode("utf-8")),
    ]
    try:
        cases.append(("gbk", utf8.replace("Artist", "艺术家").encode("gbk")))
    except UnicodeEncodeError:
        pass
    try:
        cases.append(("shift-jis", utf8.replace("Artist", "アーティスト").encode("shift_jis")))
    except UnicodeEncodeError:
        pass
    return cases


def python_audio(fixtures: dict[str, Path]) -> list[dict]:
    env = python_env({"DATA_DIR": "/tmp/zppz-compare-media-py", "DATABASE_URL": "sqlite:////tmp/zppz-compare-media-py/zppz_v2.db", "SECRET_KEY": SECRET, "ADMIN_SEED_PASSWORD": ADMIN_PASSWORD})
    Path("/tmp/zppz-compare-media-py").mkdir(parents=True, exist_ok=True)
    script = r"""
import json, sys
from pathlib import Path
from app.modules.guess_game.importer import ArchiveParseError, _audio_duration
items = json.loads(sys.stdin.read())
out = []
for item in items:
    try:
        duration = _audio_duration(Path(item["path"]), item["name"])
        out.append({"path": item["path"], "name": item["name"], "ok": True, "duration": duration})
    except ArchiveParseError as exc:
        out.append({"path": item["path"], "name": item["name"], "ok": False, "error": str(exc)})
    except Exception as exc:
        out.append({"path": item["path"], "name": item["name"], "ok": False, "error": f"{type(exc).__name__}: {exc}"})
print(json.dumps(out))
"""
    payload = [{"path": str(path), "name": name} for name, path in fixtures.items()]
    result = subprocess.run(
        [python_bin(), "-c", script],
        cwd=BACKEND,
        env=env,
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def bun_probe(mode: str, payload: dict) -> list[dict]:
    result = subprocess.run(
        [bun_bin(), "src/cli/mediaProbe.ts", mode],
        cwd=BACKEND_TS,
        env=env_for(Path("/tmp/zppz-compare-media-bun"), 8000),
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def python_maidata(cases: list[tuple[str, Path]]) -> list[dict]:
    env = python_env({"DATA_DIR": "/tmp/zppz-compare-media-py", "DATABASE_URL": "sqlite:////tmp/zppz-compare-media-py/zppz_v2.db", "SECRET_KEY": SECRET, "ADMIN_SEED_PASSWORD": ADMIN_PASSWORD})
    script = r"""
import json, sys
from pathlib import Path
from app.modules.simai.maidata_format import format_maidata_bytes
items = json.loads(sys.stdin.read())
out = []
for item in items:
    try:
        formatted = format_maidata_bytes(Path(item["path"]).read_bytes())
        out.append({"id": item["id"], "ok": True, "hex": formatted.hex()})
    except Exception as exc:
        out.append({"id": item["id"], "ok": False, "error": f"{type(exc).__name__}: {exc}"})
print(json.dumps(out))
"""
    payload = [{"id": case_id, "path": str(path)} for case_id, path in cases]
    result = subprocess.run(
        [python_bin(), "-c", script],
        cwd=BACKEND,
        env=env,
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def python_thumbnails(fixtures: dict[str, Path]) -> list[dict]:
    env = python_env({"DATA_DIR": "/tmp/zppz-compare-media-py", "DATABASE_URL": "sqlite:////tmp/zppz-compare-media-py/zppz_v2.db", "SECRET_KEY": SECRET, "ADMIN_SEED_PASSWORD": ADMIN_PASSWORD})
    Path("/tmp/zppz-compare-media-py").mkdir(parents=True, exist_ok=True)
    script = r"""
import json, shutil, sys
from pathlib import Path
from PIL import Image
from app.modules.guess_game.importer import ensure_cover_thumbnail
items = json.loads(sys.stdin.read())
out = []
for item in items:
    source = Path(item["path"])
    dest = Path(item["work"]) / source.name
    shutil.copyfile(source, dest)
    try:
        thumb = ensure_cover_thumbnail(dest)
    except Exception as exc:
        out.append({"name": item["name"], "ok": False, "error": type(exc).__name__})
        continue
    if thumb is None:
        out.append({"name": item["name"], "ok": False, "error": "none"})
        continue
    with Image.open(thumb) as image:
        rgb = image.convert("RGB")
        pixel = rgb.getpixel((rgb.size[0] // 2, rgb.size[1] // 2))
        out.append({"name": item["name"], "ok": True, "size": list(rgb.size), "pixel": list(pixel)})
print(json.dumps(out))
"""
    work = Path("/tmp/zppz-compare-thumbs-py")
    work.mkdir(parents=True, exist_ok=True)
    payload = [{"name": name, "path": str(path), "work": str(work)} for name, path in fixtures.items()]
    result = subprocess.run(
        [python_bin(), "-c", script],
        cwd=BACKEND,
        env=env,
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def bun_thumbnails(fixtures: dict[str, Path]) -> list[dict]:
    work = Path("/tmp/zppz-compare-thumbs-bun")
    work.mkdir(parents=True, exist_ok=True)
    script = r"""
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { ensureCoverThumbnail } from "./src/modules/assets/sync.ts";
const items = JSON.parse(await Bun.stdin.text());
const out = [];
for (const item of items) {
  const dest = join(item.work, item.name);
  copyFileSync(item.path, dest);
  try {
    const thumb = await ensureCoverThumbnail(dest);
    if (!thumb) {
      out.push({ name: item.name, ok: false, error: "none" });
      continue;
    }
    const { data, info } = await sharp(thumb).raw().toBuffer({ resolveWithObject: true });
    const x = Math.floor(info.width / 2);
    const y = Math.floor(info.height / 2);
    const i = (y * info.width + x) * info.channels;
    out.push({ name: item.name, ok: true, size: [info.width, info.height], pixel: [data[i], data[i+1], data[i+2]] });
  } catch (error) {
    out.push({ name: item.name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}
console.log(JSON.stringify(out));
"""
    payload = [{"name": name, "path": str(path), "work": str(work)} for name, path in fixtures.items()]
    result = subprocess.run(
        [bun_bin(), "-e", script],
        cwd=BACKEND_TS,
        env=env_for(Path("/tmp/zppz-compare-media-bun"), 8000),
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def write_thumbnail_fixtures(directory: Path) -> dict[str, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    script = r"""
from pathlib import Path
from PIL import Image
out = Path("/tmp/zppz-compare-thumb-src")
out.mkdir(parents=True, exist_ok=True)
Image.new("RGB", (1200, 800), (20, 90, 200)).save(out / "rgb.png")
Image.new("RGBA", (400, 300), (20, 90, 200, 80)).save(out / "rgba.png")
Image.new("CMYK", (800, 500), (0, 180, 200, 20)).save(out / "cmyk.jpg", format="JPEG", quality=90)
Image.new("RGB", (9450, 9468), (10, 20, 30)).save(out / "under-limit.png")
Image.new("RGB", (9450, 9470), (10, 20, 30)).save(out / "over-warning.png")
Image.new("RGB", (13380, 13380), (1, 2, 3)).save(out / "over-bomb.png")
print(out)
"""
    env = python_env()
    subprocess.run([python_bin(), "-c", script], cwd=BACKEND, env=env, check=True, stdout=subprocess.DEVNULL)
    source = Path("/tmp/zppz-compare-thumb-src")
    fixtures = {}
    for path in sorted(source.iterdir()):
        dest = directory / path.name
        dest.write_bytes(path.read_bytes())
        fixtures[path.name] = dest
    return fixtures


def run_thumbnails(work: Path) -> dict:
    fixtures = write_thumbnail_fixtures(work / "thumbnails")
    left = python_thumbnails(fixtures)
    right = bun_thumbnails(fixtures)
    diffs = []
    rows = []
    for py, bun in zip(left, right, strict=True):
        row = {"name": py["name"], "python": py, "bun": bun}
        rows.append(row)
        if py["ok"] != bun["ok"]:
            diffs.append({"name": f"thumbnail {py['name']}", "python": py, "bun": bun})
            continue
        if not py["ok"]:
            continue
        if py["size"] != bun["size"]:
            diffs.append({"name": f"thumbnail size {py['name']}", "python": py["size"], "bun": bun["size"]})
            continue
        delta = max(abs(a - b) for a, b in zip(py["pixel"], bun["pixel"], strict=True))
        # WebP round-trip can move a channel by a couple of values. CMYK used to differ by about 18.
        if delta > 4:
            diffs.append({"name": f"thumbnail color {py['name']}", "python": py["pixel"], "bun": bun["pixel"], "delta": delta})
    return {"rows": rows, "diffs": diffs}


def run_media(work: Path) -> dict:
    media_dir = work / "media"
    if media_dir.exists():
        shutil.rmtree(media_dir)
    fixtures = write_media_fixtures(media_dir / "audio")
    maidata_dir = media_dir / "maidata"
    maidata_dir.mkdir(parents=True)
    maidata_files = []
    for case_id, raw in maidata_cases():
        path = maidata_dir / f"{case_id}.txt"
        path.write_bytes(raw)
        maidata_files.append((case_id, path))

    py_audio = python_audio(fixtures)
    bun_audio = bun_probe("audio", {"audio": [{"path": str(path), "name": name} for name, path in fixtures.items()]})
    py_maidata = python_maidata(maidata_files)
    bun_maidata = bun_probe("maidata", {"maidata": [{"id": case_id, "path": str(path)} for case_id, path in maidata_files]})

    diffs = []
    audio_rows = []
    for left, right in zip(py_audio, bun_audio, strict=True):
        row = {
            "name": left["name"],
            "python_ok": left["ok"],
            "bun_ok": right["ok"],
            "python": left.get("duration") if left["ok"] else left.get("error"),
            "bun": right.get("duration") if right["ok"] else right.get("error"),
        }
        audio_rows.append(row)
        if left["ok"] != right["ok"] or (left["ok"] and left["duration"] != right["duration"]) or (not left["ok"] and left.get("error") != right.get("error")):
            diffs.append({"name": f"audio {left['name']}", "python": row["python"], "bun": row["bun"], "python_ok": left["ok"], "bun_ok": right["ok"]})

    maidata_rows = []
    for left, right in zip(py_maidata, bun_maidata, strict=True):
        same = left.get("ok") == right.get("ok") and left.get("hex") == right.get("hex") and left.get("error") == right.get("error")
        maidata_rows.append({"id": left["id"], "match": same, "python_ok": left.get("ok"), "bun_ok": right.get("ok")})
        if not same:
            diffs.append(
                {
                    "name": f"maidata {left['id']}",
                    "python": left.get("hex") or left.get("error"),
                    "bun": right.get("hex") or right.get("error"),
                }
            )
    return {"audio": audio_rows, "maidata": maidata_rows, "diffs": diffs, "ffmpeg": ffmpeg_available()}


def summarize(report: dict) -> dict:
    http_diffs = report.get("http", {}).get("comparison", {}).get("diffs", [])
    media_diffs = report.get("media", {}).get("diffs", [])
    thumbnail_diffs = report.get("thumbnails", {}).get("diffs", [])
    return {
        "mode": report.get("http", {}).get("mode"),
        "http_checks": len(report.get("http", {}).get("comparison", {}).get("checks", [])),
        "http_diffs": len(http_diffs),
        "db_equal": report.get("http", {}).get("db_equal"),
        "media_diffs": len(media_diffs),
        "thumbnail_diffs": len(thumbnail_diffs),
        "audio": report.get("media", {}).get("audio"),
        "maidata": report.get("media", {}).get("maidata"),
        "thumbnails": report.get("thumbnails", {}).get("rows"),
        "diffs": http_diffs + media_diffs + thumbnail_diffs,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", default="/tmp/zppz-compare")
    parser.add_argument("--self-check", action="store_true", help="Compare two Python instances; expect zero differences")
    parser.add_argument("--http-only", action="store_true")
    parser.add_argument("--media-only", action="store_true")
    parser.add_argument("--thumbnails-only", action="store_true")
    parser.add_argument("--left-port", type=int, default=18101)
    parser.add_argument("--right-port", type=int, default=18102)
    parser.add_argument("--report", default="")
    args = parser.parse_args()

    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    report: dict = {}
    if not args.media_only and not args.thumbnails_only:
        report["http"] = run_http(work / ("self-check" if args.self_check else "http"), self_check=args.self_check, left_port=args.left_port, right_port=args.right_port)
    if not args.http_only and not args.self_check and not args.thumbnails_only:
        report["media"] = run_media(work)
    if not args.http_only and not args.self_check and not args.media_only:
        report["thumbnails"] = run_thumbnails(work)
    summary = summarize(report)
    text = json.dumps({"summary": summary, "report": report}, ensure_ascii=False, indent=2, default=str)
    if args.report:
        Path(args.report).write_text(text)
    print(json.dumps(summary, ensure_ascii=False, indent=2, default=str))
    if summary["http_diffs"] or summary["media_diffs"] or summary["thumbnail_diffs"] or (summary["db_equal"] and not all(summary["db_equal"].values())):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
