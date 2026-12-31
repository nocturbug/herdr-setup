import json
import os
import re
import socket
import sqlite3
import sys
from pathlib import Path

_EPOCH_DIFF_100NS = 116_444_736_000_000_000
_MAX_BIRTH_CS_DIGITS = 16
_MAX_BIRTH_CS = 10**_MAX_BIRTH_CS_DIGITS - 1
_SQLITE_TIMEOUT_SEC = 1.5
_FLOW_MARKER_RE = re.compile(r"^\[herdr-flow:(backlog|ready|working|attention|review)\][ \t]+(\S.*)")
_DELIVERY_MARKER_RE = re.compile(r"^\[herdr-team:(reserved|delivered|uncertain|refused)\] id=([0-9a-f]{8,})\b")
_NO_INPUT_RE = re.compile(r"^\[herdr-team:no-input\] id=([0-9a-f]{8,})[ \t]+\S")
_WORKER_MARKER_RE = re.compile(r"^\[herdr-team:worker\] id=([0-9a-f]{8,}) role=(Athena|Hephaestus|Themis|Argus|Atlas) address=(t[a-z0-9]+) turn=(\d+)\b")
_LEGACY_WORKER_RE = re.compile(r"^\[herdr-team:worker\] role=")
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


def read_team_flow(db_path):
    """Project manual lanes from the board's durable history without changing native status."""
    conn = sqlite3.connect(f"{Path(db_path).resolve().as_uri()}?mode=ro", uri=True, timeout=_SQLITE_TIMEOUT_SEC)
    try:
        conn.execute("BEGIN")
        return _read_team_flow(conn)
    finally:
        conn.close()


def _read_team_flow(conn):
    rows = conn.execute("""
            SELECT t.id, c.body, t.assignee, EXISTS (
                SELECT 1 FROM task_links l LEFT JOIN tasks p ON p.id = l.parent_id
                WHERE l.child_id = t.id AND p.status IS NOT 'done'
            )
            FROM tasks t LEFT JOIN task_comments c ON c.task_id = t.id AND c.author = 'herdr-team'
              AND (c.body GLOB '[[]herdr-flow:*' OR c.body GLOB '[[]herdr-team:*')
            WHERE t.status = 'blocked'
              AND t.current_run_id IS NULL AND COALESCE(t.claim_lock, '') = ''
              AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id)
              AND json_extract((SELECT CASE WHEN json_valid(e.payload) THEN e.payload END FROM task_events e
                  WHERE e.task_id = t.id AND e.kind = 'blocked' ORDER BY e.id DESC LIMIT 1), '$.reason') = 'initial_status'
            ORDER BY c.id
        """).fetchall()

    history = {}
    for task_id, body, assignee, waiting in rows:
        entry = history.setdefault(task_id, {"state": "backlog", "assignee": assignee, "waiting": waiting, "phase": None, "id": None, "worker": None, "legacy_worker": False})
        if not isinstance(body, str):
            continue
        if match := _FLOW_MARKER_RE.match(body):
            entry.update(state=match[1], reason=match[2])
            if match[1] == "working":
                entry["started"] = True
        elif match := _DELIVERY_MARKER_RE.match(body):
            action, handoff_id = match.groups()
            if action == "reserved" and entry["id"] is None:
                entry.update(id=handoff_id, phase=action, legacy_worker=False)
            elif handoff_id == entry["id"] and entry["phase"] == "reserved":
                if action == "refused" and entry["worker"] is None and not entry["legacy_worker"]:
                    entry.update(id=None, phase=None)
                elif action in ("delivered", "uncertain"):
                    entry["phase"] = action
        elif (match := _WORKER_MARKER_RE.match(body)) and match[1] == entry["id"]:
            # Keep the primary owner; other contributors are recorded in comments.
            entry["worker"] = entry["worker"] or match[2]
        elif entry["id"] and _LEGACY_WORKER_RE.match(body):
            entry["legacy_worker"] = True
        elif (match := _NO_INPUT_RE.match(body)) and match[1] == entry["id"]:
            if entry["phase"] == "uncertain" and entry["worker"] is None and not entry["legacy_worker"]:
                entry.update(id=None, phase=None)

    flow = {}
    for task_id, entry in history.items():
        state = entry["state"]
        worker = entry["worker"]
        reason = entry.get("reason")
        if reason is None:
            if entry["phase"] or entry["legacy_worker"]:
                continue  # Preserve legacy handoffs until explicitly adopted.
            reason = "Waiting for scope review or approval"
        if entry["assignee"] and state != "backlog":
            continue  # Native assigned tasks are not eligible for manual dispatch.
        if state == "review" and not worker and not entry.get("started"):
            state = "attention"
        if state not in ("attention", "review"):
            if worker:
                state = "accepted"
            elif entry["phase"]:
                state = entry["phase"]
            elif state == "ready" and entry["waiting"]:
                state, reason = "attention", "A dependency is not Done"
        flow[task_id] = {"state": state, "reason": reason, "worker": worker}
    return flow


def read_board_snapshot(db_path):
    """Fast, coherent read of cards and lanes; no CLI scheduler/readiness side effects."""
    path = Path(db_path)
    if not path.is_absolute():
        raise ValueError("board DB path must be absolute")
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=_SQLITE_TIMEOUT_SEC)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        tasks = [dict(row) for row in conn.execute("""
            SELECT t.id, t.title, t.body, t.status, t.assignee, t.workspace_kind, t.workspace_path, t.result,
                   (SELECT MAX(c.id) FROM task_comments c WHERE c.task_id = t.id) AS last_comment,
                   (SELECT MAX(e.id) FROM task_events e WHERE e.task_id = t.id) AS last_event
            FROM tasks t WHERE t.status != 'archived' ORDER BY t.priority DESC, t.created_at, t.id
        """)]
        flow = _read_team_flow(conn)
    finally:
        conn.close()
    return {"tasks": tasks, "flow": flow, "activity": read_activity(path) if any(t["status"] == "running" for t in tasks) else {}}


def read_bound_board(slug):
    """Read the named board directly using Hermes' on-disk board layout."""
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        raise ValueError("invalid board slug")
    if os.environ.get("HERMES_KANBAN_DB") or os.environ.get("HERMES_KANBAN_TASK") or os.environ.get("HERMES_DELEGATED_CHILD_CONTEXT"):
        raise ValueError("cannot resolve a board from a pinned worker environment")
    suffix = os.environ.get("HERMES_DATA_DIR_SUFFIX", "")
    if os.name == "nt":
        native = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local") / ("hermes" + suffix)
    else:
        native = Path.home() / (".hermes" + suffix)
    override = os.environ.get("HERMES_KANBAN_HOME", "").strip()
    home = os.environ.get("HERMES_HOME", "").strip()
    if override:
        root = Path(override).expanduser()
    elif home:
        root = Path(os.path.expandvars(home)).expanduser().resolve()
        if root.is_relative_to(native.resolve()):
            root = native
        elif root.parent.name == "profiles":
            root = root.parent.parent
    else:
        root = native
    if not root.is_absolute():
        raise ValueError("Kanban home must be absolute")

    root = root.resolve()
    directory = root / "kanban" / "boards" / slug
    meta_path = directory / "board.json"
    if meta_path.resolve() != meta_path:
        raise ValueError("board metadata path does not match the bound board")
    metadata = json.loads(meta_path.read_text(encoding="utf-8-sig")) if slug != "default" or meta_path.exists() else {}
    if not isinstance(metadata, dict) or metadata.get("archived") or metadata.get("slug", slug) != slug:
        raise ValueError("bound board is archived or its metadata is invalid")
    db = (root if slug == "default" else directory) / "kanban.db"
    if db.resolve() != db:
        raise ValueError("board database path does not match the bound board")
    board = {"slug": slug, "default_workdir": metadata.get("default_workdir")}
    return {"board": board, **read_board_snapshot(db)}


def main(raw_argv=None):
    argv = list(sys.argv[1:] if raw_argv is None else raw_argv)
    if len(argv) not in (1, 2) or not isinstance(argv[0], str) or not argv[0].strip():
        sys.stdout.write("{}\n")
        sys.stdout.flush()
        return 1
    if len(argv) == 2 and argv[0] == "--bound-board":
        try:
            activity = read_bound_board(argv[1])
        except (OSError, ValueError, sqlite3.Error):
            return 1
    elif len(argv) == 2:
        if argv[1] not in ("--team-flow", "--snapshot") or not Path(argv[0]).is_absolute():
            return 1
        activity = read_board_snapshot(argv[0]) if argv[1] == "--snapshot" else {"activity": read_activity(argv[0]), "flow": read_team_flow(argv[0])}
    else:
        activity = read_activity(argv[0])
    sys.stdout.write(json.dumps(activity) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
