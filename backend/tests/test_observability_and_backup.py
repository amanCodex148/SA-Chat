import json
import logging
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
RETENTION_SCRIPT = REPO_ROOT / "ops" / "scripts" / "retention-sachat.ps1"


def test_health_ready_reports_dependency_status_and_degrades_on_redis_outage(test_env):
    client = test_env["client"]

    ok = client.get("/health/ready")
    assert ok.status_code == 200
    assert ok.json() == {
        "status": "ok",
        "service": "sa-chat-api",
        "checks": {"postgres": "ok", "redis": "ok", "uploads": "ok"},
    }

    test_env["redis"].unavailable = True
    degraded = client.get("/health/ready")
    assert degraded.status_code == 503
    body = degraded.json()
    assert body["status"] == "unavailable"
    assert body["checks"]["postgres"] == "ok"
    assert body["checks"]["redis"] == "unavailable"


def test_request_id_and_structured_access_logging_redact_secrets(test_env, caplog):
    client = test_env["client"]
    with caplog.at_level(logging.INFO, logger="sa_chat.access"):
        res = client.get(
            "/health",
            headers={"X-Request-ID": "req-obs-123", "Authorization": "Bearer super-secret-jwt-value"},
        )
    assert res.status_code == 200
    assert res.headers["x-request-id"] == "req-obs-123"
    messages = [rec.getMessage() for rec in caplog.records if rec.name == "sa_chat.access"]
    assert any("method=GET path=/health status=200" in msg and "request_id=req-obs-123" in msg for msg in messages)
    assert all("super-secret-jwt-value" not in msg for msg in messages)


def test_backup_retention_script_protects_recent_newest_and_non_manifest_dirs(tmp_path: Path):
    if shutil.which("powershell") is None:
        pytest.skip("Windows PowerShell is not installed in this Linux container")
    if not RETENTION_SCRIPT.exists():
        raise AssertionError(f"Missing {RETENTION_SCRIPT}")

    now = datetime.now(timezone.utc)
    # Create 5 timestamped backups across distinct days/months + 1 unrelated folder.
    stamps = [
        now - timedelta(hours=2),      # newest (< 24h) -> must be kept
        now - timedelta(days=2),       # daily -> kept
        now - timedelta(days=10),      # weekly/monthly -> kept
        now - timedelta(days=40),      # older month -> kept by KeepMonthly=2
        now - timedelta(days=120),     # oldest -> pruned when KeepDaily=1,KeepWeekly=1,KeepMonthly=2
    ]
    names = [ts.strftime("%Y%m%dT%H%M%SZ") for ts in stamps]
    for name in names:
        d = tmp_path / name
        d.mkdir()
        (d / "manifest.json").write_text(json.dumps({"backup_id": name, "status": "complete"}), encoding="utf-8")

    unrelated = tmp_path / "manual-notes"
    unrelated.mkdir()
    (unrelated / "keep.txt").write_text("do not touch", encoding="utf-8")

    proc = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(RETENTION_SCRIPT),
            "-BackupRoot",
            str(tmp_path),
            "-KeepDaily",
            "2",
            "-KeepWeekly",
            "2",
            "-KeepMonthly",
            "2",
            "-MinAgeHours",
            "24",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(f"retention script failed: {proc.stdout}\n{proc.stderr}")

    assert (tmp_path / names[0]).exists()  # newest & < 24h protected
    assert (tmp_path / names[1]).exists()  # kept by weekly/monthly
    assert (tmp_path / names[3]).exists()  # kept by KeepMonthly=2
    assert not (tmp_path / names[4]).exists()  # oldest expired backup pruned
    assert (tmp_path / "manual-notes" / "keep.txt").exists()  # non-manifest dir untouched
