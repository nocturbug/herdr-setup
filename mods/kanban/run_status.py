import json
import socket
import sqlite3
import sys
from pathlib import Path

_EPOCH_DIFF_100NS = 116_444_736_000_000_000
_MAX_BIRTH_CS_DIGITS = 16
_MAX_BIRTH_CS = 10**_MAX_BIRTH_CS_DIGITS - 1
_SQLITE_TIMEOUT_SEC = 1.5
_ACTIVE_TASK_RUN_QUERY = """
SELECT
    t.id,
    t.current_run_id,
    t.claim_lock,
    t.worker_pid,
    t.worker_started_at,
    r.claim_lock,
    r.worker_pid,
    r.worker_started_at
FROM tasks AS t
JOIN task_runs AS r
    ON r.id = t.current_run_id
   AND r.task_id = t.id
WHERE t.status = 'running'
  AND r.status = 'running'
  AND r.ended_at IS NULL
"""
_TASK_EVENTS_QUERY = """
SELECT e.task_id, e.run_id, e.id, e.kind, e.payload
FROM task_events AS e
WHERE e.kind IN ('worker_bound', 'worker_result')
  AND EXISTS (
      SELECT 1
      FROM tasks AS t
      JOIN task_runs AS r
          ON r.id = t.current_run_id
         AND r.task_id = t.id
      WHERE t.status = 'running'
        AND r.status = 'running'
        AND r.ended_at IS NULL
        AND e.task_id = t.id
        AND e.run_id = t.current_run_id
  )
ORDER BY e.id DESC
"""

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    _SYNCHRONIZE = 0x00100000
    _ERROR_INVALID_PARAMETER = 87
    _WAIT_OBJECT_0 = 0x00000000
    _WAIT_TIMEOUT = 0x00000102

    class _FILETIME(ctypes.Structure):
        _fields_ = [
            ("dwLowDateTime", wintypes.DWORD),
            ("dwHighDateTime", wintypes.DWORD),
        ]

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    _kernel32.WaitForSingleObject.restype = wintypes.DWORD
    _kernel32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
        ctypes.POINTER(_FILETIME),
    ]
    _kernel32.GetProcessTimes.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.CloseHandle.restype = wintypes.BOOL


def process_birth(pid):
    """Return Unix birth time in centiseconds for a live PID, 0 if gone, or None if unknown."""
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0 or pid > 0xFFFFFFFF:
        return None
    if sys.platform != "win32":
        # Non-Windows birth-time probing is not implemented; fail closed as unknown.
        return None

    ctypes.set_last_error(0)
    handle = _kernel32.OpenProcess(
        _PROCESS_QUERY_LIMITED_INFORMATION | _SYNCHRONIZE,
        False,
        pid,
    )
    if not handle:
        return 0 if ctypes.get_last_error() == _ERROR_INVALID_PARAMETER else None

    try:
        wait_before = _kernel32.WaitForSingleObject(handle, 0)
        if wait_before == _WAIT_OBJECT_0:
            return 0
        if wait_before != _WAIT_TIMEOUT:
            return None

        creation = _FILETIME()
        exit_time = _FILETIME()
        kernel_time = _FILETIME()
        user_time = _FILETIME()
        if not _kernel32.GetProcessTimes(
            handle,
            ctypes.byref(creation),
            ctypes.byref(exit_time),
            ctypes.byref(kernel_time),
            ctypes.byref(user_time),
        ):
            return None

        wait_after = _kernel32.WaitForSingleObject(handle, 0)
        if wait_after == _WAIT_OBJECT_0:
            return 0
        if wait_after != _WAIT_TIMEOUT:
            return None

        raw_100ns = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
        if raw_100ns <= _EPOCH_DIFF_100NS:
            return None
        birth_cs = round(((raw_100ns - _EPOCH_DIFF_100NS) / 10_000_000) * 100)
        return birth_cs if birth_cs > 0 else None
    finally:
        _kernel32.CloseHandle(handle)


def _parse_windows_birth_cs(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if 0 < value <= _MAX_BIRTH_CS else None
    if isinstance(value, str) and value.startswith("|"):
        raw_cs = value[1:]
        if 0 < len(raw_cs) <= _MAX_BIRTH_CS_DIGITS and raw_cs.isascii() and raw_cs.isdigit():
            parsed = int(raw_cs)
            return parsed if parsed > 0 else None
    return None


def _parse_json_dict(raw):
    if not isinstance(raw, str) or not raw:
        return None
    try:
        parsed = json.loads(raw)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _resolve_bound_worker(events, claim_lock):
    bound_id = None
    bound_pid = None
    bound_birth = None
    for event_id, kind, raw_payload in events:
        if kind != "worker_bound":
            continue
        payload = _parse_json_dict(raw_payload)
        if payload is None:
            return None
        if payload.get("claim_lock") != claim_lock:
            continue
        pid = payload.get("pid")
        birth = _parse_windows_birth_cs(payload.get("started_at"))
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0 or birth is None:
            return None
        bound_id = event_id
        bound_pid = pid
        bound_birth = birth
        break

    if bound_id is None:
        return None

    for event_id, kind, raw_payload in events:
        if kind != "worker_result" or event_id <= bound_id:
            continue
        payload = _parse_json_dict(raw_payload)
        if payload is None:
            return None
        if payload.get("claim_lock") != claim_lock:
            continue
        res_pid = payload.get("pid")
        if not isinstance(res_pid, bool) and isinstance(res_pid, int) and res_pid == bound_pid:
            return (bound_id, bound_pid, bound_birth, True)

    return (bound_id, bound_pid, bound_birth, False)


def _probe_state(pid, expected_birth, probe, cache):
    if pid not in cache:
        cache[pid] = probe(pid)
    actual = cache[pid]
    if isinstance(actual, bool) or not isinstance(actual, int):
        return "unknown"
    if actual == 0:
        return "dead"
    if actual > 0:
        return "live" if actual == expected_birth else "reused"
    return "unknown"


def read_activity(db_path, probe=process_birth):
    """Read verified local worker activity for running tasks without writing the DB."""
    if not isinstance(db_path, (str, Path)):
        return {}
    raw_path = str(db_path)
    if not raw_path or not raw_path.strip() or any(ch in raw_path for ch in "\x00\r\n"):
        return {}
    candidate = Path(raw_path)
    if not candidate.is_absolute():
        return {}

    conn = None
    try:
        path = candidate.resolve()
        if not path.is_file():
            return {}
        conn = sqlite3.connect(
            f"{path.as_uri()}?mode=ro",
            uri=True,
            timeout=_SQLITE_TIMEOUT_SEC,
            isolation_level=None,
        )
        conn.execute("BEGIN")
        rows = conn.execute(_ACTIVE_TASK_RUN_QUERY).fetchall()
        event_rows = conn.execute(_TASK_EVENTS_QUERY).fetchall() if rows else ()
    except (OSError, ValueError, TypeError, sqlite3.Error):
        return {}
    finally:
        if conn is not None:
            conn.close()

    events_by_run = {}
    for ev_task_id, ev_run_id, ev_id, ev_kind, ev_payload in event_rows:
        if (
            not isinstance(ev_task_id, str)
            or not ev_task_id
            or ev_run_id is None
            or isinstance(ev_id, bool)
            or not isinstance(ev_id, int)
        ):
            continue
        events_by_run.setdefault((ev_task_id, ev_run_id), []).append((ev_id, ev_kind, ev_payload))

    local_prefix = f"{socket.gethostname()}:"
    probe_cache = {}
    activity = {}
    for task_id, current_run_id, t_lock, t_pid, t_started, r_lock, r_pid, r_started in rows:
        if not isinstance(task_id, str) or not task_id or current_run_id is None:
            continue
        if (
            not isinstance(t_lock, str)
            or not isinstance(r_lock, str)
            or t_lock != r_lock
            or not t_lock.startswith(local_prefix)
            or len(t_lock) <= len(local_prefix)
        ):
            continue
        if (
            isinstance(t_pid, bool)
            or isinstance(r_pid, bool)
            or not isinstance(t_pid, int)
            or not isinstance(r_pid, int)
            or t_pid <= 0
            or t_pid != r_pid
        ):
            continue
        if type(t_started) is not type(r_started) or t_started != r_started:
            continue
        submitter_birth = _parse_windows_birth_cs(t_started)
        if submitter_birth is None:
            continue

        submitter_state = _probe_state(t_pid, submitter_birth, probe, probe_cache)
        if submitter_state in ("dead", "reused"):
            activity[task_id] = "paused"
            continue

        bound = _resolve_bound_worker(events_by_run.get((task_id, current_run_id), ()), t_lock)
        if bound is None:
            continue
        _bound_id, bound_pid, bound_birth, has_result = bound
        if has_result:
            activity[task_id] = "paused"
            continue

        bound_state = _probe_state(bound_pid, bound_birth, probe, probe_cache)
        if bound_state in ("dead", "reused"):
            activity[task_id] = "paused"
        elif bound_state == "live" and submitter_state == "live":
            activity[task_id] = "running"

    return activity


def main(raw_argv=None):
    argv = list(sys.argv[1:] if raw_argv is None else raw_argv)
    if len(argv) != 1 or not isinstance(argv[0], str) or not argv[0].strip():
        sys.stdout.write("{}\n")
        sys.stdout.flush()
        return 1
    sys.stdout.write(json.dumps(read_activity(argv[0])) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
