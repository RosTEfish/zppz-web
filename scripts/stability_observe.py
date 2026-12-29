#!/usr/bin/env python3
"""Local stage 7 stability observation for the Bun backend.

Creates a throwaway SQLite database and data directory, starts the Bun API and
submission worker, and measures:

  * a long-lived SSE connection held open across the whole run
  * a sequence of submission jobs processed one after another by the worker
  * what happens when a supervised worker exits abnormally, followed by a
    relaunch (the deployment units use systemd ``Restart=always`` and
    ``RestartSec=5``; this script relaunches the supervisor directly because a
    container normally has no systemd).

Nothing in this script connects to production, object storage, or an existing
database. It only uses local files and 127.0.0.1.

  python3 scripts/stability_observe.py --seconds 60 --submissions 6
  python3 scripts/stability_observe.py --report /path/to/report.json --work /tmp/work
"""

from __future__ import annotations

import argparse
import io
import json
import os
import shutil
import select
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from http.client import HTTPConnection
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_TS = ROOT / "backend-ts"
VALID_MP3 = BACKEND_TS / "tests" / "fixtures" / "valid-cbr.mp3"
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082"
)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def chart_zip(title: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("nested/maidata.txt", f"&title={title}\n&artist=Stability\n&lv_4=13\n&inote_4=(120){{1}},\n")
        archive.writestr("nested/bg.png", PNG)
        archive.writestr("nested/track.mp3", VALID_MP3.read_bytes())
    return buf.getvalue()


class HttpClient:
    def __init__(self, port: int, timeout: float = 60.0) -> None:
        self.port = port
        self.timeout = timeout
        self.cookie: str | None = None

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: object | None = None,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        use_cookie: bool = True,
    ) -> tuple[int, dict[str, str], bytes]:
        request_headers: dict[str, str] = {}
        if headers:
            request_headers.update(headers)
        if use_cookie and self.cookie:
            request_headers["Cookie"] = self.cookie
        payload = body
        if json_body is not None:
            payload = json.dumps(json_body).encode("utf-8")
            request_headers.setdefault("Content-Type", "application/json")
        conn = HTTPConnection("127.0.0.1", self.port, timeout=self.timeout)
        try:
            conn.request(method, path, body=payload, headers=request_headers)
            response = conn.getresponse()
            data = response.read()
            resp_headers = {key.lower(): value for key, value in response.getheaders()}
            set_cookie = response.getheader("Set-Cookie")
            if set_cookie:
                first = set_cookie.split(";", 1)[0].strip()
                if first.startswith("zppz_session="):
                    self.cookie = first
            return response.status, resp_headers, data
        finally:
            conn.close()

    def json(self, method: str, path: str, *, json_body: object | None = None, headers: dict[str, str] | None = None, use_cookie: bool = True) -> tuple[int, object]:
        status, _, data = self.request(method, path, json_body=json_body, headers=headers, use_cookie=use_cookie)
        try:
            return status, json.loads(data.decode("utf-8"))
        except Exception:
            return status, data.decode("utf-8", "replace")


def wait_health(port: int, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            conn = HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                conn.request("GET", "/health")
                response = conn.getresponse()
                response.read()
                if response.status == 200:
                    return
            finally:
                conn.close()
        except Exception:
            pass
        time.sleep(0.2)
    raise RuntimeError(f"API on port {port} did not become healthy")


def set_manual_phase(db_path: Path, phase: str, *, song_limit: int | None = None) -> None:
    con = sqlite3.connect(db_path, timeout=10)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        event_id = con.execute("SELECT id FROM events WHERE is_current = 1").fetchone()[0]
        con.execute(
            "UPDATE event_settings SET phase_mode = 'manual', manual_phase = ? WHERE event_id = ?",
            (phase, event_id),
        )
        if song_limit is not None:
            con.execute("UPDATE event_settings SET participant_song_limit = ? WHERE event_id = ?", (song_limit, event_id))
        con.commit()
    finally:
        con.close()


def wait_for_log(path: Path, needles: list[str], timeout: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        text = path.read_text(errors="replace") if path.exists() else ""
        if all(needle in text for needle in needles):
            return True
        time.sleep(0.1)
    return False


def child_pids(pid: int) -> list[int]:
    path = Path(f"/proc/{pid}/task/{pid}/children")
    if not path.exists():
        return []
    raw = path.read_text().split()
    return [int(value) for value in raw if value.isdigit()]


def process_cmdline(pid: int) -> str:
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        return ""


def process_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def rss_kb(pid: int) -> int | None:
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    except OSError:
        return None
    return None


class SseRecorder:
    def __init__(self, port: int, cookie: str, stop_event: threading.Event) -> None:
        self.port = port
        self.cookie = cookie
        self.stop_event = stop_event
        self.thread = threading.Thread(target=self._run, name="sse-recorder", daemon=True)
        self.lock = threading.Lock()
        self.started = threading.Event()
        self.result: dict[str, object] = {
            "status": None,
            "headers": {},
            "retry_seen": False,
            "events": {},
            "event_count": 0,
            "keepalives": 0,
            "error": None,
            "opened_at": None,
            "closed_at": None,
            "bytes": 0,
        }
        self.sock: socket.socket | None = None

    def start(self) -> None:
        self.thread.start()
        if not self.started.wait(timeout=15) or self.result["status"] != 200:
            raise RuntimeError(f"SSE connection failed: {self.result}")

    def _feed(self, buffer: str, complete: bool = True) -> str:
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            line = line.rstrip("\r")
            if line.startswith("retry:"):
                with self.lock:
                    self.result["retry_seen"] = True
            elif line.startswith("event:"):
                topic = line.split(":", 1)[1].strip()
                with self.lock:
                    events = self.result["events"]
                    assert isinstance(events, dict)
                    events[topic] = int(events.get(topic, 0)) + 1
                    self.result["event_count"] = int(self.result["event_count"]) + 1
            elif line.startswith(": keepalive"):
                with self.lock:
                    self.result["keepalives"] = int(self.result["keepalives"]) + 1
        return buffer

    def _run(self) -> None:
        try:
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
            self.sock = sock
            request = (
                f"GET /api/v1/events HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"Cookie: {self.cookie}\r\n"
                f"Accept: text/event-stream\r\n"
                f"Accept-Encoding: identity\r\n"
                f"Connection: keep-alive\r\n\r\n"
            )
            sock.sendall(request.encode("latin-1"))
            raw = b""
            while b"\r\n\r\n" not in raw:
                chunk = sock.recv(4096)
                if not chunk:
                    raise RuntimeError("connection closed before response headers")
                raw += chunk
            head, body = raw.split(b"\r\n\r\n", 1)
            lines = head.decode("latin-1").split("\r\n")
            status = int(lines[0].split(" ", 2)[1])
            headers: dict[str, str] = {}
            for header in lines[1:]:
                if ":" in header:
                    key, value = header.split(":", 1)
                    headers[key.strip().lower()] = value.strip()
            with self.lock:
                self.result["status"] = status
                self.result["headers"] = headers
                self.result["opened_at"] = time.time()
            self.started.set()
            if status != 200:
                return
            chunked = "chunked" in headers.get("transfer-encoding", "").lower()
            text_buffer = ""
            chunk_buffer = body
            chunk_remaining: int | None = None
            awaiting_size = chunked
            eof = False
            while not self.stop_event.is_set() and not eof:
                # Drain any complete chunked frames already buffered.
                while True:
                    if not chunked:
                        if chunk_buffer:
                            text_buffer = self._feed(text_buffer + chunk_buffer.decode("utf-8", "replace"))
                            chunk_buffer = b""
                        break
                    if awaiting_size:
                        marker = chunk_buffer.find(b"\r\n")
                        if marker < 0:
                            break
                        size_line = chunk_buffer[:marker].split(b";", 1)[0].strip()
                        chunk_buffer = chunk_buffer[marker + 2 :]
                        chunk_remaining = int(size_line, 16)
                        awaiting_size = False
                        if chunk_remaining == 0:
                            eof = True
                            break
                    if chunk_remaining is not None:
                        if len(chunk_buffer) < chunk_remaining + 2:
                            break
                        payload = chunk_buffer[:chunk_remaining]
                        chunk_buffer = chunk_buffer[chunk_remaining + 2 :]
                        chunk_remaining = None
                        awaiting_size = True
                        text_buffer = self._feed(text_buffer + payload.decode("utf-8", "replace"))
                if eof:
                    break
                try:
                    ready, _, _ = select.select([sock], [], [], 0.25)
                except (OSError, ValueError):
                    break
                if not ready:
                    continue
                try:
                    data = sock.recv(4096)
                except OSError as error:
                    if not self.stop_event.is_set():
                        with self.lock:
                            self.result["error"] = repr(error)
                    break
                if not data:
                    break
                with self.lock:
                    self.result["bytes"] = int(self.result["bytes"]) + len(data)
                chunk_buffer += data
            if not chunked and chunk_buffer:
                self._feed(text_buffer + chunk_buffer.decode("utf-8", "replace"))
        except Exception as error:
            with self.lock:
                self.result["error"] = repr(error)
            self.started.set()
        finally:
            with self.lock:
                self.result["closed_at"] = time.time()
            try:
                if self.sock:
                    self.sock.close()
            except Exception:
                pass

    def stop(self) -> dict[str, object]:
        self.stop_event.set()
        if self.sock:
            try:
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self.sock.close()
            except OSError:
                pass
        self.thread.join(timeout=5)
        with self.lock:
            result = dict(self.result)
            result["events"] = dict(self.result["events"])  # type: ignore[arg-type]
            opened = result.get("opened_at")
            closed = result.get("closed_at")
            result["duration_seconds"] = round(float(closed) - float(opened), 3) if opened and closed else None
            result.pop("opened_at", None)
            result.pop("closed_at", None)
            return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=60.0, help="how long the SSE connection stays open")
    parser.add_argument("--submissions", type=int, default=6, help="number of consecutive submission jobs")
    parser.add_argument("--work", default="", help="working directory (default: temporary directory, removed afterwards)")
    parser.add_argument("--report", default="", help="write the JSON observation report here")
    parser.add_argument("--bun", default=os.environ.get("BUN", ""), help="Bun binary (default: PATH)")
    parser.add_argument("--keep", action="store_true", help="keep the temporary working directory")
    args = parser.parse_args()

    bun = args.bun or shutil.which("bun")
    if not bun:
        raise SystemExit("bun binary not found; pass --bun or add bun to PATH")
    if not VALID_MP3.exists():
        raise SystemExit(f"missing fixture: {VALID_MP3}")

    owned_workdir = not bool(args.work)
    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="zppz-stability-"))
    if args.work:
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)
    data_dir = work / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "app.db"
    port = free_port()
    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{Path(bun).parent}{os.pathsep}{env.get('PATH', '')}",
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "PUBLIC_BASE_URL": f"http://127.0.0.1:{port}",
            "DATA_DIR": str(data_dir),
            "DATABASE_URL": f"sqlite:///{db_path}",
            "SECRET_KEY": "stability-local-secret-key",
            "WEBHOOK_SIGNING_MASTER_KEY": "stability-local-webhook-signing-key",
            "ADMIN_SEED_CODE": "admin",
            "ADMIN_SEED_PASSWORD": "stability-admin-password",
            "OBJECT_STORAGE_BACKEND": "local",
            "PREVIEW_ENABLED": "false",
            "BAN_EXTERNAL_PROVIDER": "disabled",
            "SENTRY_DSN": "",
            "SSE_POLL_SECONDS": "0.2",
            "SSE_KEEPALIVE_EVERY": "25",
        }
    )
    logs = work / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    processes: list[subprocess.Popen] = []
    report: dict[str, object] = {
        "bun": str(bun),
        "bun_version": subprocess.check_output([bun, "--version"], text=True).strip(),
        "python": sys.version.split()[0],
        "local_only": True,
        "configured_sse_seconds": args.seconds,
        "configured_submissions": args.submissions,
    }

    def start_process(label: str, argv: list[str], extra_env: dict[str, str] | None = None) -> subprocess.Popen:
        proc_env = env.copy()
        if extra_env:
            proc_env.update(extra_env)
        log_path = logs / f"{label}.log"
        handle = open(log_path, "ab", buffering=0)
        proc = subprocess.Popen(argv, cwd=str(BACKEND_TS), env=proc_env, stdout=handle, stderr=subprocess.STDOUT)
        proc._log_handle = handle  # type: ignore[attr-defined]
        proc._log_path = log_path  # type: ignore[attr-defined]
        processes.append(proc)
        return proc

    def stop_process(proc: subprocess.Popen | None, timeout: float = 25.0, label: str = "") -> int | None:
        if not proc:
            return None
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        handle = getattr(proc, "_log_handle", None)
        if handle:
            handle.close()
        if label:
            report[f"{label}_log_tail"] = Path(getattr(proc, "_log_path")).read_text(errors="replace").splitlines()[-20:]
        return proc.returncode

    server: subprocess.Popen | None = None
    worker: subprocess.Popen | None = None
    supervisor: subprocess.Popen | None = None
    try:
        prepare = subprocess.run(
            [bun, "src/cli/prepare.ts"],
            cwd=str(BACKEND_TS),
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        if prepare.returncode != 0:
            raise RuntimeError(f"prepare failed: {prepare.stdout}{prepare.stderr}")

        server = start_process("server", [bun, "src/server.ts"])
        wait_health(port)
        report["server_rss_kb_at_start"] = rss_kb(server.pid)

        client = HttpClient(port)
        status, body = client.json(
            "POST",
            "/api/v1/auth/register",
            json_body={
                "user_code": "stability_player",
                "qq_id": "10001",
                "password": "stability-password-1",
                "identity": "participant",
            },
            use_cookie=False,
        )
        if status != 201 or not client.cookie:
            raise RuntimeError(f"register failed: {status} {body}")
        player_cookie = client.cookie

        set_manual_phase(db_path, "registration", song_limit=args.submissions + 2)
        song_ids: list[int] = []
        for index in range(args.submissions + 1):
            status, body = client.json(
                "POST",
                "/api/v1/song-pool/me",
                json_body={
                    "song_name": f"Stability Song {index}",
                    "artist": "Stability Artist",
                    "song_type": "A",
                    "remark": "",
                    "acknowledge_ban_warning": True,
                },
            )
            if status != 200:
                raise RuntimeError(f"song create failed: {status} {body}")
            assert isinstance(body, dict)
            song_ids.append(int(body["id"]))
        set_manual_phase(db_path, "submission_1")
        report["setup"] = {"songs_created": len(song_ids), "phase": "submission_1"}

        worker = start_process("submission-worker", [bun, "src/workers/submissionWorker.ts"], {"SUBMISSION_WORKER_CLEANUP": "1"})
        if not wait_for_log(worker._log_path, ["submission worker started"]):  # type: ignore[attr-defined]
            raise RuntimeError("submission worker did not start")

        sse_stop = threading.Event()
        sse = SseRecorder(port, player_cookie, sse_stop)
        sse_started_at = time.monotonic()
        sse.start()

        job_ids: list[str] = []
        upload_started = time.monotonic()
        for index in range(args.submissions):
            payload = chart_zip(f"Stability Chart {index}")
            status, body = client.json(
                "POST",
                "/api/v1/submissions/upload-intents",
                json_body={
                    "file_name": f"stability-{index}.zip",
                    "file_size": len(payload),
                    "content_type": "application/zip",
                    "track": "normal",
                    "song_id": song_ids[index],
                    "acknowledge_ban_warning": True,
                },
            )
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f"upload intent failed: {status} {body}")
            intent_id = str(body["id"])
            upload_url = str(body["upload_url"])
            status, headers, data = client.request(
                "PUT",
                upload_url,
                body=payload,
                headers={"Content-Type": "application/zip"},
            )
            if status != 204:
                raise RuntimeError(f"intent upload failed for {index}: {status} {data[:300]!r}")
            status, body = client.json("POST", f"/api/v1/submissions/upload-intents/{intent_id}/complete")
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f"intent complete failed: {status} {body}")
            job_ids.append(str(body["id"]))
        report["submissions_submitted_seconds"] = round(time.monotonic() - upload_started, 3)

        deadline = time.monotonic() + 120
        jobs: list[tuple[str, str, str | None, str | None]] = []
        while True:
            con = sqlite3.connect(db_path, timeout=10)
            try:
                jobs = con.execute(
                    "SELECT id, status, created_at, finished_at FROM submission_processing_jobs WHERE id IN (%s)"
                    % ",".join("?" for _ in job_ids),
                    job_ids,
                ).fetchall()
            finally:
                con.close()
            if len(jobs) == len(job_ids) and all(row[1] in ("completed", "failed", "cancelled") for row in jobs):
                break
            if time.monotonic() > deadline:
                raise RuntimeError(f"submission jobs did not finish: {jobs}")
            time.sleep(0.25)
        processing_finished = time.monotonic()

        con = sqlite3.connect(db_path, timeout=10)
        try:
            submission_count = con.execute("SELECT COUNT(*) FROM submissions").fetchone()[0]
            pending_jobs = con.execute(
                "SELECT COUNT(*) FROM submission_processing_jobs WHERE status IN ('queued','processing')"
            ).fetchone()[0]
        finally:
            con.close()
        download_checks = []
        for row in jobs:
            if row[1] != "completed":
                continue
            con = sqlite3.connect(db_path, timeout=10)
            try:
                submission_id = con.execute(
                    "SELECT result_submission_id FROM submission_processing_jobs WHERE id = ?", (row[0],)
                ).fetchone()[0]
            finally:
                con.close()
            if submission_id is None:
                continue
            status, _, data = client.request("GET", f"/api/v1/submissions/{submission_id}/download")
            members: list[str] = []
            if status == 200:
                try:
                    with zipfile.ZipFile(io.BytesIO(data)) as archive:
                        members = archive.namelist()
                except Exception as error:
                    members = [f"invalid zip: {error}"]
            download_checks.append({"submission_id": submission_id, "status": status, "members": members})
        report["consecutive_submissions"] = {
            "submitted": len(job_ids),
            "statuses": {str(status): sum(1 for row in jobs if row[1] == status) for status in sorted({row[1] for row in jobs})},
            "processing_seconds": round(processing_finished - upload_started, 3),
            "submissions_in_db": submission_count,
            "active_jobs_left": pending_jobs,
            "downloads": download_checks,
            "worker_rss_kb": rss_kb(worker.pid) if worker.poll() is None else None,
        }

        remaining = args.seconds - (time.monotonic() - sse_started_at)
        if remaining > 0:
            time.sleep(remaining)
        sse_result = sse.stop()
        report["long_lived_sse"] = sse_result
        report["server_rss_kb_after_jobs"] = rss_kb(server.pid)

        status, _, body = client.request("GET", "/health")
        report["server_healthy_after_run"] = status == 200

        # Stop the standalone worker before exercising the supervisor process
        # that the deployment units run.
        worker_exit = stop_process(worker, label="standalone_worker")
        worker = None
        report["standalone_worker_clean_exit"] = worker_exit

        supervisor = start_process(
            "supervisor-1",
            [bun, "src/workers/supervisor.ts"],
        )
        if not wait_for_log(
            supervisor._log_path, ["submission worker started", "webhook worker started"], timeout=30
        ):  # type: ignore[attr-defined]
            raise RuntimeError("supervisor did not start both workers")
        children = child_pids(supervisor.pid)
        submission_child = next((pid for pid in children if "submissionWorker.ts" in process_cmdline(pid)), None)
        webhook_child = next((pid for pid in children if "webhookWorker.ts" in process_cmdline(pid)), None)
        if not submission_child or not webhook_child:
            raise RuntimeError(f"could not identify worker children: {children}")
        crash_started = time.monotonic()
        os.kill(submission_child, signal.SIGKILL)
        try:
            supervisor_exit = supervisor.wait(timeout=20)
        except subprocess.TimeoutExpired:
            supervisor.kill()
            supervisor_exit = supervisor.wait(timeout=5)
        crash_seconds = round(time.monotonic() - crash_started, 3)
        time.sleep(0.3)
        sibling_alive = process_alive(webhook_child)
        supervisor_log = Path(supervisor._log_path).read_text(errors="replace")  # type: ignore[attr-defined]
        report["worker_abnormal_exit"] = {
            "killed_pid": submission_child,
            "killed_signal": "SIGKILL",
            "supervisor_exit_code": supervisor_exit,
            "supervisor_exit_seconds": crash_seconds,
            "sibling_worker_stopped": not sibling_alive,
            "supervisor_reported_exit": "a worker exited with status" in supervisor_log,
            "restart_mechanism": "systemd Restart=always RestartSec=5 (deployment unit); supervisor itself exits for systemd to restart",
        }

        # Simulate systemd reviving the unit. After the 5 s RestartSec the same
        # supervisor unit starts both workers again.
        time.sleep(0.5)
        supervisor = start_process("supervisor-2", [bun, "src/workers/supervisor.ts"])
        if not wait_for_log(
            supervisor._log_path, ["submission worker started", "webhook worker started"], timeout=30
        ):  # type: ignore[attr-defined]
            raise RuntimeError("relaunched supervisor did not start both workers")
        children_after = child_pids(supervisor.pid)
        submission_child_after = next((pid for pid in children_after if "submissionWorker.ts" in process_cmdline(pid)), None)
        webhook_child_after = next((pid for pid in children_after if "webhookWorker.ts" in process_cmdline(pid)), None)

        # Enqueue one more job after the relaunch and confirm the new worker handles it.
        payload = chart_zip("Stability After Restart")
        status, body = client.json(
            "POST",
            "/api/v1/submissions/upload-intents",
            json_body={
                "file_name": "stability-after-restart.zip",
                "file_size": len(payload),
                "content_type": "application/zip",
                "track": "normal",
                "song_id": song_ids[-1],
                "acknowledge_ban_warning": True,
            },
        )
        if status != 200 or not isinstance(body, dict):
            raise RuntimeError(f"post-restart intent failed: {status} {body}")
        intent_id = str(body["id"])
        status, _, data = client.request(
            "PUT",
            str(body["upload_url"]),
            body=payload,
            headers={"Content-Type": "application/zip"},
        )
        if status != 204:
            raise RuntimeError(f"post-restart upload failed: {status} {data[:200]!r}")
        status, body = client.json("POST", f"/api/v1/submissions/upload-intents/{intent_id}/complete")
        if status != 200 or not isinstance(body, dict):
            raise RuntimeError(f"post-restart complete failed: {status} {body}")
        last_job = str(body["id"])
        deadline = time.monotonic() + 60
        last_status = None
        while time.monotonic() < deadline:
            con = sqlite3.connect(db_path, timeout=10)
            try:
                row = con.execute("SELECT status FROM submission_processing_jobs WHERE id = ?", (last_job,)).fetchone()
            finally:
                con.close()
            last_status = row[0] if row else None
            if last_status in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.25)
        report["worker_relaunch"] = {
            "submission_worker_running": bool(submission_child_after and process_alive(submission_child_after)),
            "webhook_worker_running": bool(webhook_child_after and process_alive(webhook_child_after)),
            "submission_worker_pid": submission_child_after,
            "webhook_worker_pid": webhook_child_after,
            "job_after_restart_status": last_status,
        }
        supervisor_clean_exit = stop_process(supervisor, label="supervisor_after_relaunch")
        supervisor = None
        report["supervisor_clean_exit_after_relaunch"] = supervisor_clean_exit
    finally:
        for proc in (supervisor, worker, server):
            if proc is not None:
                try:
                    if proc.poll() is None:
                        proc.send_signal(signal.SIGTERM)
                        try:
                            proc.wait(timeout=15)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait(timeout=5)
                except Exception:
                    pass
                handle = getattr(proc, "_log_handle", None)
                if handle:
                    try:
                        handle.close()
                    except Exception:
                        pass
        if not args.report:
            pass
        if owned_workdir and not args.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            report["work_dir"] = str(work)

    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.report:
        Path(args.report).write_text(text + "\n")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
