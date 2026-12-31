import argparse
import contextlib
import hashlib
import importlib.util
import json
import os
import queue
import re
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

try:
    import msvcrt
except ImportError:
    msvcrt = None

_TEAM_PATH = Path(__file__).resolve().parent / "team.py"
_LEGACY_WRAPPER_PATH = Path(__file__).resolve().parent.parent.parent / "scripts" / "agy-resume.py"
_PROGRESS_ID_RE = re.compile(r"[0-9a-f]{24,40}")


def _load_team():
    spec = importlib.util.spec_from_file_location("project_team", _TEAM_PATH)
    if spec is None or spec.loader is None:
        raise ImportError("Unable to load team module")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


team = _load_team()


def _sanitized_env():
    return {
        k: v
        for k, v in os.environ.items()
        if k not in ("HC_SESSION", "HC_SOCKET", "HC_SCOPE", "OSC7577_TOKEN", "XDG_STATE_HOME", "XDG_CONFIG_HOME") and not k.startswith("HC_TERMINAL")
    }


def _default_run_cmd(argv, cwd=None, input_text=None, timeout=30):
    try:
        return subprocess.run(
            list(argv),
            cwd=cwd,
            input=input_text,
            env=_sanitized_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            shell=False,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise TimeoutError(f"{Path(argv[0]).name} timed out") from exc


def _first_existing(candidates):
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate.resolve())
    return str(candidates[0].resolve())


def _default_paths():
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    home = Path.home()
    base_local = Path(local_app_data) if local_app_data else (home / "AppData" / "Local")
    beside_wrapper = Path(__file__).resolve().parent / "agy-resume.py"
    wrapper = beside_wrapper if beside_wrapper.is_file() else _LEGACY_WRAPPER_PATH

    return {
        "hc_exe": _first_existing(
            (
                base_local / "Programs" / "herdr-core" / "hc.exe",
                base_local / "herdr-core" / "bin" / "hc.exe",
                base_local / "herdr-core" / "hc.exe",
                base_local / "herdr" / "bin" / "hc.exe",
                base_local / "herdr" / "hc.exe",
            )
        ),
        "herdr_app_exe": _first_existing(
            (
                base_local / "Programs" / "herdr-app" / "herdr-app.exe",
                base_local / "herdr" / "herdr-app.exe",
                base_local / "herdr" / "bin" / "herdr-app.exe",
                base_local / "Programs" / "herdr" / "herdr-app.exe",
                base_local / "herdr-core" / "bin" / "herdr-app.exe",
            )
        ),
        "hermes_exe": _first_existing(
            (
                base_local / "hermes" / "bin" / "hermes.exe",
                base_local / "hermes" / "hermes.exe",
            )
        ),
        "agy_exe": _first_existing(
            (
                base_local / "agy" / "bin" / "agy.exe",
                base_local / "Programs" / "agy" / "agy.exe",
            )
        ),
        "python_exe": str(Path(sys.executable).resolve()),
        "wrapper_path": str(wrapper.resolve()),
        "hermes_db_path": str((base_local / "hermes" / "state.db").resolve()),
        "core_registry_path": str((base_local / "herdr-core" / "default" / "terminals.json").resolve()),
        "lock_dir": str((base_local / "herdr-core" / "default" / "locks").resolve()),
    }


def project_lock_path(folder, lock_dir=None):
    target_key = os.path.normcase(team.canonical_path(folder))
    digest = hashlib.sha256(target_key.encode("utf-8")).hexdigest()[:16]
    base_dir = Path(lock_dir) if lock_dir else Path(_default_paths()["lock_dir"])
    return str(base_dir / f"project-{digest}.lock")


def _validate_progress_id(progress_id):
    if not isinstance(progress_id, str):
        raise TypeError("progress_id must be a string")
    if not _PROGRESS_ID_RE.fullmatch(progress_id):
        raise ValueError("progress_id must be 24-40 lowercase hex characters")
    return progress_id


def _progress_file_path(progress_id):
    valid = _validate_progress_id(progress_id)
    return Path(__file__).resolve().parents[2] / "data" / "project-team" / f"progress-{valid}.json"


def _write_progress_file(progress_path, payload):
    tmp_path = progress_path.parent / f"{progress_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    encoded = json.dumps(payload)
    try:
        progress_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path.write_text(encoded, encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(tmp_path, progress_path)
                return
            except PermissionError:
                if attempt == 4:
                    break
                time.sleep(0.01 * (attempt + 1))
            except OSError:
                break
    except OSError:
        pass
    finally:
        try:
            tmp_path.unlink()
        except OSError:
            pass


def _cleanup_progress_files(progress_id):
    progress_path = _progress_file_path(progress_id)
    prefix = f"{progress_path.name}."
    try:
        for candidate in progress_path.parent.glob(f"progress-{progress_id}.json*"):
            name = candidate.name
            if name == progress_path.name or (name.startswith(prefix) and name.endswith(".tmp")):
                try:
                    candidate.unlink()
                except OSError:
                    pass
    except OSError:
        pass


@contextlib.contextmanager
def _project_lock(folder, lock_dir=None):
    lock_file = Path(project_lock_path(folder, lock_dir))
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(str(lock_file), os.O_CREAT | os.O_EXCL | os.O_RDWR)
    except FileExistsError as exc:
        raise RuntimeError("project provisioning lock is already held") from exc

    locked_msvcrt = False
    try:
        if msvcrt is not None:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                locked_msvcrt = True
            except OSError as exc:
                raise RuntimeError("project provisioning lock is busy") from exc
        yield str(lock_file)
    finally:
        if locked_msvcrt and msvcrt is not None:
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
        try:
            os.close(fd)
        finally:
            try:
                lock_file.unlink()
            except FileNotFoundError:
                pass


def _run_json(run_cmd, argv, label):
    res = run_cmd(argv)
    if res.returncode != 0:
        raise RuntimeError(f"{label} failed")
    try:
        return json.loads(res.stdout)
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"{label} returned invalid JSON") from exc


def _read_registry_by_address(registry_path):
    path = Path(registry_path)
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError("unable to read core registry") from exc
    terminals = raw.get("terminals") if isinstance(raw, dict) else None
    if not isinstance(terminals, dict):
        return {}

    by_address = {}
    for entry in terminals.values():
        if not isinstance(entry, dict):
            continue
        addr = entry.get("address")
        if not isinstance(addr, str) or not addr:
            continue
        pid = entry.get("pid")
        words = entry.get("resume", {}).get("words") if isinstance(entry.get("resume"), dict) else None
        word_entry = words.get(str(pid)) if isinstance(words, dict) and pid is not None else None
        if word_entry is None and isinstance(words, dict) and words:
            word_entry = next(iter(words.values()))
        record = word_entry.get("record") if isinstance(word_entry, dict) else None
        if not isinstance(record, dict):
            continue
        owner = record.get("owner") if isinstance(record.get("owner"), dict) else {}
        owner_pid = owner.get("pid") if isinstance(owner.get("pid"), int) and not isinstance(owner.get("pid"), bool) else pid
        by_address[addr] = {
            "address": addr,
            "pid": pid,
            "owner_pid": owner_pid,
            "ancestor_pids": [a.get("pid") for a in record.get("ancestors", []) if isinstance(a, dict)],
            "state": entry.get("state"),
            "argv": list(record.get("argv")) if isinstance(record.get("argv"), list) else [],
            "owner_cwd": record.get("owner_cwd"),
        }
    return by_address


def _parse_hermes_resume_argv(argv):
    profile = "default"
    session_id = None
    for idx, token in enumerate(argv):
        if token in ("-p", "--profile") and idx + 1 < len(argv):
            profile = argv[idx + 1]
        elif token == "--resume" and idx + 1 < len(argv):
            session_id = argv[idx + 1]
    return profile, session_id


def _read_db_session(db_path, session_id):
    path = Path(db_path)
    if not path.is_file() or not session_id:
        return None
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        row = conn.execute(
            "SELECT id, model, cwd, profile_name FROM sessions WHERE id = ?",
            (session_id,),
        ).fetchone()
    finally:
        conn.close()
    if not row:
        return None
    return {"id": row[0], "model": row[1], "cwd": row[2], "profile_name": row[3]}


def _same_existing_dir(candidate, target_key):
    if not isinstance(candidate, str) or not candidate.strip():
        return False
    try:
        return os.path.normcase(team.canonical_path(candidate)) == target_key
    except (TypeError, ValueError, OSError):
        return False


def _norm_exe_path(path):
    return os.path.normcase(str(Path(path).resolve(strict=False)))


def _verify_owner_pid(reg, term):
    owner_pid = reg.get("owner_pid")
    if isinstance(owner_pid, bool) or not isinstance(owner_pid, int) or owner_pid <= 0:
        raise ValueError("saved record missing valid live owner PID")
    root_pid = term.get("pid")
    fg = term.get("foreground")
    fg_pid = fg.get("pid") if isinstance(fg, dict) else None
    live_pids = {p for p in (root_pid, fg_pid) if isinstance(p, int) and not isinstance(p, bool) and p > 0}
    # The Windows launcher can be an ancestor of the Python resume reporter.
    ancestors = set(reg.get("ancestor_pids", []))
    if reg.get("state") != "live" or reg.get("pid") != root_pid or not (live_pids & ({owner_pid} | ancestors)):
        raise ValueError("saved record owner does not match live terminal")
    if os.name == "nt" and owner_pid not in live_pids:
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel.OpenProcess(0x1000, False, owner_pid)
        if not handle:
            raise ValueError("saved resume owner is no longer running")
        kernel.CloseHandle(handle)


def _verify_parent_in_active_local_space(
    run_cmd,
    herdr_app_bin,
    hc_bin,
    space_id,
    parent,
    folder,
    registry_by_addr,
    db_path,
):
    target_key = os.path.normcase(team.canonical_path(folder)) if folder is not None else None

    ls_data = _run_json(run_cmd, [herdr_app_bin, "ls"], "herdr-app ls")
    spaces = ls_data.get("spaces") if isinstance(ls_data, dict) else None
    if not isinstance(spaces, list):
        raise ValueError("invalid herdr-app spaces payload")

    live_local_space_ids = set()
    for entry in spaces:
        if not isinstance(entry, dict) or entry.get("machine"):
            continue
        sid = entry.get("id")
        if not isinstance(sid, str) or "/" in sid:
            continue
        try:
            team._validate_local_id(sid, "space_id")
        except (TypeError, ValueError):
            continue
        live_local_space_ids.add(sid)

    space = next((s for s in spaces if isinstance(s, dict) and s.get("id") == space_id), None)
    if not space or space.get("active") is not True or space.get("machine") or "/" in space_id:
        raise ValueError("target space is not an active local space")

    active_tabs = [t for t in (space.get("tabs") or ()) if isinstance(t, dict) and t.get("active") is True]
    pane_match = None
    for tab in active_tabs:
        for pane in tab.get("terminals") or ():
            if isinstance(pane, dict) and pane.get("terminal") == parent:
                pane_match = pane
                break
        if pane_match is not None:
            break

    if not pane_match or (pane_match.get("app") or "").strip().lower() != "hermes":
        raise ValueError("parent must be a Hermes pane in the active tab of the active local space")

    parent_term = _run_json(run_cmd, [hc_bin, "get", parent, "--json"], "hc get parent")
    if parent_term.get("state") != "live" or parent_term.get("parent") is not None:
        raise ValueError("parent terminal must be a live direct terminal")
    if team._canonical_engine(parent_term) != "hermes":
        raise ValueError("parent terminal is not Hermes")

    reg = registry_by_addr.get(parent)
    if reg is None:
        raise ValueError(
            "Hermes session record is missing; wait for Hermes to finish starting, then Retry or Preview."
        )
    _verify_owner_pid(reg, parent_term)
    try:
        saved_folder = team.canonical_path(reg.get("owner_cwd"))
    except (TypeError, ValueError, OSError) as exc:
        raise ValueError("parent saved resume workspace is missing or invalid") from exc
    saved_key = os.path.normcase(saved_folder)
    if target_key is not None and saved_key != target_key:
        raise ValueError("parent saved resume workspace mismatch")

    _profile, sess_id = _parse_hermes_resume_argv(reg["argv"])
    if not sess_id:
        raise ValueError(
            "Hermes session record is missing session id; wait for Hermes to finish starting, then Retry or Preview."
        )
    db_row = _read_db_session(db_path, sess_id)
    if not db_row:
        raise ValueError(
            "Hermes session is not persisted yet; wait for Hermes to finish starting, then Retry or Preview."
        )
    if not _same_existing_dir(db_row.get("cwd"), saved_key):
        raise ValueError("parent saved DB session workspace mismatch")

    return saved_folder, live_local_space_ids


def _verify_resume_record(role_entry, addr, folder, registry_by_addr, db_path, wrapper_path, agy_exe):
    target_key = os.path.normcase(team.canonical_path(folder))
    reg = registry_by_addr.get(addr)
    if reg is None:
        raise ValueError(f"missing core registry resume record for {role_entry['role']}")
    if not _same_existing_dir(reg.get("owner_cwd"), target_key):
        raise ValueError(f"resume owner_cwd mismatch for {role_entry['role']}")

    argv = reg["argv"]
    if role_entry["cli"] == "agy":
        if len(argv) < 4:
            raise ValueError("Atlas resume record too short")
        allowed_wrappers = {_norm_exe_path(wrapper_path), _norm_exe_path(_LEGACY_WRAPPER_PATH)}
        candidate = Path(argv[1])
        if not candidate.is_absolute():
            raise ValueError("Atlas resume record wrapper path invalid")
        if _norm_exe_path(argv[1]) not in allowed_wrappers:
            # A previously provisioned Atlas may still use the identical source wrapper.
            if candidate.name != "agy-resume.py" or not candidate.is_file() or candidate.read_bytes() != Path(wrapper_path).read_bytes():
                raise ValueError("Atlas resume record wrapper path invalid")
        if not os.path.isabs(argv[2]) or _norm_exe_path(argv[2]) != _norm_exe_path(agy_exe):
            raise ValueError("Atlas resume record agy executable mismatch")
        team._require_uuid(argv[3])
        if "--model" not in argv or argv.index("--model") + 1 >= len(argv):
            raise ValueError("Atlas resume record missing model")
        if argv[argv.index("--model") + 1] != role_entry["model"]:
            raise ValueError("Atlas resume record model mismatch")
        if "--effort" not in argv or argv.index("--effort") + 1 >= len(argv):
            raise ValueError("Atlas resume record missing effort")
        if argv[argv.index("--effort") + 1] != role_entry["effort"]:
            raise ValueError("Atlas resume record effort mismatch")
        return None

    profile, sess_id = _parse_hermes_resume_argv(argv)
    if not sess_id:
        raise ValueError(f"Hermes resume record missing session id for {role_entry['role']}")
    db_row = _read_db_session(db_path, sess_id)
    if not db_row:
        raise ValueError(f"missing Hermes session row for {role_entry['role']}")
    if not _same_existing_dir(db_row.get("cwd"), target_key):
        raise ValueError(f"Hermes session cwd mismatch for {role_entry['role']}")
    if db_row.get("profile_name") and db_row.get("profile_name") != profile:
        raise ValueError(f"Hermes session profile mismatch for {role_entry['role']}")
    return db_row


def _verify_existing_worker(
    role,
    terminal,
    folder,
    parent,
    run_cmd,
    hc_bin,
    registry_by_addr,
    db_path,
    wrapper_path,
    agy_exe,
):
    entry = team._require_role(role)
    target = team.canonical_path(folder)
    target_key = os.path.normcase(target)

    addr = terminal.get("address")
    if not isinstance(addr, str) or not addr:
        raise ValueError("existing worker missing address")
    fresh = _run_json(run_cmd, [hc_bin, "get", addr, "--json"], "hc get worker")

    if fresh.get("state") != "live" or fresh.get("parent") != parent:
        raise ValueError(f"existing worker {role} failed parent/live check")
    if fresh.get("keep") is not True or fresh.get("die_with_parent") is not False:
        raise ValueError(f"existing worker {role} failed lifecycle flag check")
    foreground = fresh.get("foreground")
    if not isinstance(foreground, dict) or not _same_existing_dir(foreground.get("cwd"), target_key):
        raise ValueError(f"existing worker {role} workspace mismatch")

    engine = team._canonical_engine(fresh)
    expected_engines = ("agy", "antigravity") if entry["cli"] == "agy" else ("hermes",)
    if engine not in expected_engines:
        raise ValueError(f"existing worker {role} engine mismatch")

    if team._detect_role(fresh) != role:
        raise ValueError(f"existing worker {role} role identity mismatch")

    labels = fresh.get("labels")
    label_val = labels.get("personal.worker-name") if isinstance(labels, dict) else None
    if label_val is not None and team._match_role_text(label_val) != role:
        raise ValueError(f"existing worker {role} label mismatch")

    db_row = _verify_resume_record(entry, addr, target, registry_by_addr, db_path, wrapper_path, agy_exe)
    _verify_owner_pid(registry_by_addr[addr], fresh)
    if db_row is not None and db_row.get("model") != entry["model"]:
        raise ValueError(f"existing worker {role} model mismatch")

    return fresh


def _inspect_context(
    folder,
    space_id,
    parent,
    bindings,
    *,
    run_cmd,
    herdr_app_bin,
    hc_bin,
    hermes_bin,
    agy_bin,
    hermes_db_path,
    core_registry_path,
    wrapper_path,
):
    team._validate_local_id(space_id, "space_id")
    team._validate_local_id(parent, "parent")
    if bindings is not None and not isinstance(bindings, dict):
        raise TypeError("bindings must be a dict or None")
    target = team.canonical_path(folder)

    registry_by_addr = _read_registry_by_address(core_registry_path)
    saved_workspace, live_local_space_ids = _verify_parent_in_active_local_space(
        run_cmd, herdr_app_bin, hc_bin, space_id, parent, target, registry_by_addr, hermes_db_path
    )
    filtered_bindings = (
        {k: v for k, v in bindings.items() if isinstance(k, str) and k in live_local_space_ids}
        if bindings is not None
        else None
    )

    hc_ls_data = _run_json(run_cmd, [hc_bin, "ls", "--json"], "hc ls")
    terminals = hc_ls_data.get("terminals") if isinstance(hc_ls_data, dict) else None
    if not isinstance(terminals, list):
        raise ValueError("invalid hc ls payload")

    boards = _run_json(run_cmd, [hermes_bin, "kanban", "boards", "list", "--all", "--json"], "boards list")
    if not isinstance(boards, list):
        raise ValueError("invalid boards list payload")

    # hc ls omits foreground.cwd and PID. Use the address's resume record only to plan;
    # reuse still requires hc get, a matching live owner and the saved session.
    candidates = []
    for term in terminals:
        if isinstance(term, dict) and term.get("parent") == parent:
            reg = registry_by_addr.get(term.get("address"))
            if reg and reg["state"] == "live":
                term = {**term, "cwd": reg["owner_cwd"]}
        candidates.append(term)
    scope = team.plan_scope(space_id, parent, target, boards, candidates, bound=None, bindings=filtered_bindings)
    board_slug = scope["board"]
    board_exists = any(
        isinstance(b, dict)
        and b.get("slug") == board_slug
        and not b.get("archived")
        and b.get("status") != "archived"
        for b in boards
    )

    verified_existing = {}
    for role, term in scope["roster"]["existing"].items():
        verified_existing[role] = _verify_existing_worker(
            role,
            term,
            target,
            parent,
            run_cmd,
            hc_bin,
            registry_by_addr,
            hermes_db_path,
            wrapper_path,
            agy_bin,
        )

    return {
        "target": target,
        "scope": scope,
        "board_exists": board_exists,
        "saved_workspace": saved_workspace,
        "verified_existing": verified_existing,
    }


def _default_acp_rpc(agy_exe, folder, timeout=20.0):
    proc = subprocess.Popen(
        [agy_exe, "acp"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        cwd=folder,
        env=_sanitized_env(),
        text=True,
        encoding="utf-8",
    )
    lines = queue.Queue()

    def _reader():
        try:
            for line in proc.stdout:
                lines.put(line)
        except OSError:
            pass
        finally:
            lines.put(None)

    thread = threading.Thread(target=_reader, daemon=True)
    thread.start()
    deadline = time.monotonic() + timeout

    def _await_response(expected_id):
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("ACP handshake timed out")
            try:
                line = lines.get(timeout=remaining)
            except queue.Empty as exc:
                raise TimeoutError("ACP handshake timed out") from exc
            if line is None:
                raise RuntimeError("ACP process closed stdout unexpectedly")
            line = line.strip()
            if not line:
                continue
            msg = json.loads(line)
            if msg.get("id") == expected_id:
                if "error" in msg:
                    raise RuntimeError("ACP request failed")
                return msg

    try:
        init_req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {"name": "herdr-project-team", "version": "0.1.0"},
            },
        }
        proc.stdin.write(json.dumps(init_req) + "\n")
        proc.stdin.flush()
        _await_response(1)

        new_req = {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {"cwd": folder, "mcpServers": []},
        }
        proc.stdin.write(json.dumps(new_req) + "\n")
        proc.stdin.flush()
        new_resp = _await_response(2)

        session_id = (new_resp.get("result") or {}).get("sessionId")
        team._require_uuid(session_id)
        return session_id
    finally:
        for stream in (proc.stdin, proc.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            try:
                proc.kill()
            except OSError:
                pass


def _term_turn(term):
    if isinstance(term.get("turn"), int) and not isinstance(term.get("turn"), bool):
        return term["turn"]
    status = term.get("status")
    if isinstance(status, dict) and isinstance(status.get("turn"), int) and not isinstance(status.get("turn"), bool):
        return status["turn"]
    return None


def _wait_until_ready(run_cmd, hc_bin, addr, expected_apps, *, timeout=30.0, poll_interval=0.25):
    deadline = time.monotonic() + timeout
    while True:
        term = _run_json(run_cmd, [hc_bin, "get", addr, "--json"], "hc get ready")
        status = term.get("status")
        if isinstance(status, dict):
            app = (status.get("app") or "").strip().lower()
            state = (status.get("state") or "").strip().lower()
            awaiting_trust = (
                app in ("agy", "antigravity") and state == "blocked"
                and status.get("kind") == "permission" and status.get("msg") == "Trust this folder?"
            )
            if term.get("state") == "live" and app in expected_apps and (state in ("idle", "done") or awaiting_trust):
                return term
        if time.monotonic() >= deadline:
            raise TimeoutError("worker did not reach ready idle/done state")
        if poll_interval > 0:
            time.sleep(min(poll_interval, max(0.0, deadline - time.monotonic())))


def _read_screen_text(run_cmd, hc_bin, addr):
    read_res = run_cmd([hc_bin, "read", addr, "--json"])
    if read_res.returncode != 0 or not read_res.stdout:
        return ""
    try:
        payload = json.loads(read_res.stdout)
        if isinstance(payload, dict):
            return str(payload.get("text", ""))
    except ValueError:
        pass
    return str(read_res.stdout)


def _send_and_wait_turn_done(run_cmd, hc_bin, addr, prompt_text, expected_apps, *, timeout=60.0, poll_interval=0.25):
    before_term = _run_json(run_cmd, [hc_bin, "get", addr, "--json"], "hc get before send")
    before_turn = _term_turn(before_term)

    res = run_cmd([hc_bin, "send", addr, prompt_text])
    if res.returncode != 0:
        raise RuntimeError("failed to send command to worker")

    deadline = time.monotonic() + timeout
    while True:
        term = _run_json(run_cmd, [hc_bin, "get", addr, "--json"], "hc get turn")
        status = term.get("status")
        turn = _term_turn(term)
        newer_turn = turn is not None and (before_turn is None or turn > before_turn)
        if isinstance(status, dict):
            app = (status.get("app") or "").strip().lower()
            state = (status.get("state") or "").strip().lower()
            if term.get("state") == "live" and app in expected_apps and state in ("done", "idle") and newer_turn:
                return term
        if time.monotonic() >= deadline:
            raise TimeoutError("worker turn did not complete")
        if poll_interval > 0:
            time.sleep(min(poll_interval, max(0.0, deadline - time.monotonic())))


def _send_and_verify_ack(
    run_cmd,
    hc_bin,
    addr,
    prompt_body,
    *,
    timeout=60.0,
    poll_interval=0.25,
):
    ack_token = f"ACK-{uuid.uuid4().hex[:12]}"
    full_prompt = f"{prompt_body} Reply with only the exact single line: {ack_token}"
    _send_and_wait_turn_done(
        run_cmd,
        hc_bin,
        addr,
        full_prompt,
        ("hermes",),
        timeout=timeout,
        poll_interval=poll_interval,
    )
    text = _read_screen_text(run_cmd, hc_bin, addr)
    if not any(line.strip() == ack_token for line in text.splitlines()):
        raise RuntimeError("worker did not emit standalone ACK line")


def _ensure_board(run_cmd, hermes_bin, board_slug, folder, board_exists):
    if not board_exists:
        create_res = run_cmd(
            [hermes_bin, "kanban", "boards", "create", board_slug, "--default-workdir", folder]
        )
        if create_res.returncode != 0:
            raise RuntimeError("failed to create project board")
    boards = _run_json(run_cmd, [hermes_bin, "kanban", "boards", "list", "--all", "--json"], "verify boards list")
    if not isinstance(boards, list):
        raise RuntimeError("invalid boards verification payload")
    resolved = team.board_for(boards, folder, bound=board_slug)
    if resolved != board_slug:
        raise RuntimeError("board verification mismatch")


def detect(
    space_id,
    parent,
    bindings=None,
    *,
    run_cmd=None,
    hermes_db_path=None,
    core_registry_path=None,
    hc_exe=None,
    herdr_app_exe=None,
):
    """Resolve the verified saved project folder for a live direct Hermes parent in an active local space."""
    team._validate_local_id(space_id, "space_id")
    team._validate_local_id(parent, "parent")
    if bindings is not None and not isinstance(bindings, dict):
        raise TypeError("bindings must be a dict or None")

    defaults = _default_paths()
    runner = run_cmd or _default_run_cmd
    hc_bin = hc_exe or defaults["hc_exe"]
    herdr_app_bin = herdr_app_exe or defaults["herdr_app_exe"]
    db_path = hermes_db_path or defaults["hermes_db_path"]
    reg_path = core_registry_path or defaults["core_registry_path"]

    registry_by_addr = _read_registry_by_address(reg_path)
    folder, _live_spaces = _verify_parent_in_active_local_space(
        runner,
        herdr_app_bin,
        hc_bin,
        space_id,
        parent,
        None,
        registry_by_addr,
        db_path,
    )
    return {
        "space_id": space_id,
        "parent": parent,
        "folder": folder,
    }


def plan(
    folder,
    space_id,
    parent,
    bindings=None,
    *,
    run_cmd=None,
    hermes_db_path=None,
    core_registry_path=None,
    hc_exe=None,
    herdr_app_exe=None,
    hermes_exe=None,
    agy_exe=None,
    wrapper_path=None,
):
    """Return a read-only safe summary of board and project-team roster."""
    defaults = _default_paths()
    runner = run_cmd or _default_run_cmd
    hc_bin = hc_exe or defaults["hc_exe"]
    herdr_app_bin = herdr_app_exe or defaults["herdr_app_exe"]
    hermes_bin = hermes_exe or defaults["hermes_exe"]
    agy_bin = agy_exe or defaults["agy_exe"]
    db_path = hermes_db_path or defaults["hermes_db_path"]
    reg_path = core_registry_path or defaults["core_registry_path"]
    wrapper = wrapper_path or defaults["wrapper_path"]

    ctx = _inspect_context(
        folder,
        space_id,
        parent,
        bindings,
        run_cmd=runner,
        herdr_app_bin=herdr_app_bin,
        hc_bin=hc_bin,
        hermes_bin=hermes_bin,
        agy_bin=agy_bin,
        hermes_db_path=db_path,
        core_registry_path=reg_path,
        wrapper_path=wrapper,
    )
    scope = ctx["scope"]
    return {
        "space_id": scope["space_id"],
        "parent": scope["parent"],
        "folder": scope["folder"],
        "board": scope["board"],
        "board_exists": ctx["board_exists"],
        "saved_workspace": ctx["saved_workspace"],
        "roster": {
            "existing": {
                role: {
                    "address": term.get("address"),
                    "name": term.get("name"),
                    "engine": team._canonical_engine(term),
                }
                for role, term in ctx["verified_existing"].items()
            },
            "missing": [
                {
                    "role": item["role"],
                    "name": item["name"],
                    "display_name": item["display_name"],
                    "model": item["model"],
                    "cli": item["cli"],
                }
                for item in scope["roster"]["missing"]
            ],
        },
    }


def apply(
    folder,
    space_id,
    parent,
    bindings=None,
    *,
    run_cmd=None,
    acp_rpc=None,
    hermes_db_path=None,
    core_registry_path=None,
    lock_dir=None,
    hc_exe=None,
    herdr_app_exe=None,
    hermes_exe=None,
    agy_exe=None,
    python_exe=None,
    wrapper_path=None,
    ready_timeout=30.0,
    ack_timeout=60.0,
    poll_interval=0.25,
    expected_board=None,
    progress=None,
):
    """Verify board and launch any missing verified workers under a project-specific lock."""
    defaults = _default_paths()
    runner = run_cmd or _default_run_cmd
    acp = acp_rpc or _default_acp_rpc
    hc_bin = hc_exe or defaults["hc_exe"]
    herdr_app_bin = herdr_app_exe or defaults["herdr_app_exe"]
    hermes_bin = hermes_exe or defaults["hermes_exe"]
    agy_bin = agy_exe or defaults["agy_exe"]
    py_bin = python_exe or defaults["python_exe"]
    db_path = hermes_db_path or defaults["hermes_db_path"]
    reg_path = core_registry_path or defaults["core_registry_path"]
    wrapper = wrapper_path or defaults["wrapper_path"]
    total_steps = 1 + len(team.ROLES)

    def emit(completed, message, role=None):
        if progress is None:
            return
        event = {
            "completed": completed,
            "total": total_steps,
            "message": message,
        }
        if role is not None:
            event["role"] = role
        progress(event)

    with _project_lock(folder, lock_dir or defaults["lock_dir"]):
        emit(0, "Verifying Hermes session and existing workers…")
        ctx = _inspect_context(
            folder,
            space_id,
            parent,
            bindings,
            run_cmd=runner,
            herdr_app_bin=herdr_app_bin,
            hc_bin=hc_bin,
            hermes_bin=hermes_bin,
            agy_bin=agy_bin,
            hermes_db_path=db_path,
            core_registry_path=reg_path,
            wrapper_path=wrapper,
        )
        target = ctx["target"]
        scope = ctx["scope"]
        board_slug = scope["board"]
        if expected_board is not None and board_slug != expected_board:
            raise ValueError("Board changed after preview. Run Preview again.")

        emit(0, f"Verifying board {board_slug}..." if ctx["board_exists"] else f"Creating board {board_slug}...")
        _ensure_board(runner, hermes_bin, board_slug, target, ctx["board_exists"])

        workers = {
            role: {
                "address": term.get("address"),
                "name": term.get("name"),
                "reused": True,
                "needs_trust": role == "Atlas" and (term.get("status") or {}).get("msg") == "Trust this folder?",
            }
            for role, term in ctx["verified_existing"].items()
        }
        completed = 1 + len(workers)
        emit(
            completed,
            f"Board {board_slug} verified"
            + (f" ({len(workers)} existing worker{'s' if len(workers) != 1 else ''} reused)" if workers else ""),
        )

        for item in scope["roster"]["missing"]:
            reg_before = _read_registry_by_address(reg_path)
            _verify_parent_in_active_local_space(
                runner, herdr_app_bin, hc_bin, space_id, parent, target, reg_before, db_path
            )

            role = item["role"]
            display = item["display_name"]
            role_entry = team._require_role(role)
            emit(completed, f"Starting {display}...", role=role)

            if role_entry["cli"] == "agy":
                conv_uuid = acp(agy_bin, target)
                team._require_uuid(conv_uuid)
                raw_launch = team.build_launch(
                    role,
                    parent,
                    target,
                    hermes_bin,
                    agy_bin,
                    py_bin,
                    wrapper,
                    conversation=conv_uuid,
                )
                launch_argv = [hc_bin, "run", "--json", *raw_launch[2:]]
                launched = _run_json(runner, launch_argv, f"launch {role}")
                addr = launched.get("address")
                if not isinstance(addr, str) or not addr:
                    raise RuntimeError(f"missing address for launched {role}")
                emit(completed, f"Verifying {display} setup...", role=role)
                fresh = _wait_until_ready(
                    runner, hc_bin, addr, ("agy", "antigravity"), timeout=ready_timeout, poll_interval=poll_interval
                )
                team.verify_worker(role, fresh, target, parent)
                reg_after = _read_registry_by_address(reg_path)
                _verify_resume_record(role_entry, addr, target, reg_after, db_path, wrapper, agy_bin)
                needs_trust = fresh.get("status", {}).get("state") == "blocked"
                workers[role] = {
                    "address": addr,
                    "name": item["name"],
                    "reused": False,
                    "needs_trust": needs_trust,
                }
                completed += 1
                emit(
                    completed,
                    f"Atlas trust folder confirmation pending ({display})" if needs_trust else f"{display} ready",
                    role=role,
                )
                continue

            raw_launch = team.build_launch(
                role,
                parent,
                target,
                hermes_bin,
                agy_bin,
                py_bin,
                wrapper,
            )
            launch_argv = [hc_bin, "run", "--json", *raw_launch[2:]]
            launched = _run_json(runner, launch_argv, f"launch {role}")
            addr = launched.get("address")
            if not isinstance(addr, str) or not addr:
                raise RuntimeError(f"missing address for launched {role}")

            _wait_until_ready(
                runner, hc_bin, addr, ("hermes",), timeout=ready_timeout, poll_interval=poll_interval
            )

            reg_mid = _read_registry_by_address(reg_path)
            startup_ok = False
            try:
                db_mid = _verify_resume_record(role_entry, addr, target, reg_mid, db_path, wrapper, agy_bin)
                startup_ok = db_mid is not None and db_mid.get("model") == item["model"]
            except ValueError:
                startup_ok = False

            if not startup_ok:
                emit(completed, f"Switching model for {display}...", role=role)
                # Slash model changes persist without advancing an inference turn.
                response = runner([hc_bin, "send", addr, f"/model {item['model']} --provider custom"])
                if response.returncode != 0:
                    raise RuntimeError(f"model switch failed for {role}")
                deadline = time.monotonic() + ack_timeout
                while True:
                    reg_mid = _read_registry_by_address(reg_path)
                    try:
                        saved = _verify_resume_record(role_entry, addr, target, reg_mid, db_path, wrapper, agy_bin)
                        if saved and saved.get("model") == item["model"]:
                            break
                    except ValueError:
                        pass
                    if time.monotonic() >= deadline:
                        raise ValueError(f"model switch not persisted for {role}")
                    time.sleep(poll_interval)

            emit(completed, f"Verifying {display} setup...", role=role)
            prompt_body = (
                f"Assigned role: {item['display_name']}. Scope: {item['scope']} "
                f"Board: {board_slug}. Project: {target}. "
                "Use no tools and do not create or dispatch tasks."
            )
            _send_and_verify_ack(
                runner,
                hc_bin,
                addr,
                prompt_body,
                timeout=ack_timeout,
                poll_interval=poll_interval,
            )

            fresh = _run_json(runner, [hc_bin, "get", addr, "--json"], f"verify {role}")
            team.verify_worker(role, fresh, target, parent)

            reg_after = _read_registry_by_address(reg_path)
            db_row = _verify_resume_record(role_entry, addr, target, reg_after, db_path, wrapper, agy_bin)
            if db_row.get("model") != item["model"]:
                raise ValueError(f"persisted model mismatch for {role}")

            workers[role] = {
                "address": addr,
                "name": item["name"],
                "reused": False,
            }
            completed += 1
            emit(completed, f"{display} ready", role=role)

        return {
            "space_id": scope["space_id"],
            "parent": scope["parent"],
            "folder": target,
            "board": board_slug,
            "workers": workers,
        }


def _parse_bindings_arg(raw):
    if raw is None or raw == "" or raw == "null":
        return None
    data = json.loads(raw)
    if data is not None and not isinstance(data, dict):
        raise ValueError("bindings JSON must be an object or null")
    return data


def main(raw_argv=None):
    parser = argparse.ArgumentParser(prog="provision.py")
    parser.add_argument("action", choices=("detect", "plan", "apply"))
    parser.add_argument("space")
    parser.add_argument("parent")
    parser.add_argument("folder")
    parser.add_argument("bindings_json", nargs="?", default=None)
    parser.add_argument("--expected-board")
    parser.add_argument("--progress-id", default=None)
    args = parser.parse_args(raw_argv)

    validated_progress_id = None
    try:
        bindings = _parse_bindings_arg(args.bindings_json)
        if args.progress_id is not None:
            if args.action != "apply":
                raise ValueError("--progress-id is only supported for apply")
            validated_progress_id = _validate_progress_id(args.progress_id)

        progress_cb = None
        if validated_progress_id is not None:
            progress_path = _progress_file_path(validated_progress_id)
            progress_cb = lambda payload: _write_progress_file(progress_path, payload)

        if args.action == "detect":
            out = detect(args.space, args.parent, bindings=bindings)
        elif args.action == "plan":
            out = plan(args.folder, args.space, args.parent, bindings=bindings)
        else:
            out = apply(
                args.folder,
                args.space,
                args.parent,
                bindings=bindings,
                expected_board=args.expected_board,
                progress=progress_cb,
            )
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
        return 0
    except (TypeError, ValueError, RuntimeError, TimeoutError, OSError) as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()
        return 1
    finally:
        if validated_progress_id is not None:
            _cleanup_progress_files(validated_progress_id)


if __name__ == "__main__":
    raise SystemExit(main())
