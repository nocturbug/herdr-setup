import importlib.util
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROVISION_PATH = Path(__file__).resolve().parent.parent / "mods" / "project-team" / "provision.py"
TEAM_PATH = Path(__file__).resolve().parent.parent / "mods" / "project-team" / "team.py"


def load_module(name, path):
    if not path.is_file():
        raise FileNotFoundError(f"Expected module at {path}")
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module spec from {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def create_hermes_db(db_path, sessions=()):
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                model TEXT,
                cwd TEXT,
                profile_name TEXT
            )
            """
        )
        for row in sessions:
            conn.execute(
                "INSERT OR REPLACE INTO sessions (id, model, cwd, profile_name) VALUES (?, ?, ?, ?)",
                (
                    row["id"],
                    row["model"],
                    row["cwd"],
                    row.get("profile_name", "default"),
                ),
            )
        conn.commit()
    finally:
        conn.close()


def read_hermes_sessions(db_path):
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute("SELECT id, model, cwd, profile_name FROM sessions").fetchall()
        return {r[0]: {"id": r[0], "model": r[1], "cwd": r[2], "profile_name": r[3]} for r in rows}
    finally:
        conn.close()


def make_registry_entry(
    pid,
    address,
    argv,
    owner_cwd,
    *,
    owner_pid=None,
    state="live",
    token="secret-osc-token-xyz",
    mac="deadbeefmac",
):
    effective_owner_pid = pid if owner_pid is None else owner_pid
    return {
        "address": address,
        "pid": pid,
        "state": state,
        "token": token,
        "resume": {
            "mac": mac,
            "words": {
                str(pid): {
                    "record": {
                        "argv": list(argv),
                        "owner_cwd": owner_cwd,
                        "owner": {"pid": effective_owner_pid},
                    }
                }
            },
        },
    }


class FakeRuntime:
    def __init__(
        self,
        *,
        spaces,
        terminals,
        boards,
        db_path,
        registry_path,
        hc_exe,
        herdr_app_exe,
        hermes_exe,
        project_dir,
        fail_board_verify=False,
        startup_model_override=None,
        persist_model_override=None,
        echo_only_ack=False,
        switch_space_after_first_launch=False,
    ):
        self.spaces = spaces
        self.terminals = {t["address"]: dict(t) for t in terminals}
        self.boards = [dict(b) for b in boards]
        self.db_path = Path(db_path)
        self.registry_path = Path(registry_path)
        self.hc_exe = hc_exe
        self.herdr_app_exe = herdr_app_exe
        self.hermes_exe = hermes_exe
        self.project_dir = project_dir
        self.fail_board_verify = fail_board_verify
        self.startup_model_override = startup_model_override
        self.persist_model_override = persist_model_override
        self.echo_only_ack = echo_only_ack
        self.switch_space_after_first_launch = switch_space_after_first_launch
        self.commands = []
        self.prompts = []
        self.reads = []
        self._screens = {addr: {"turn": 1, "text": "Ready\n> "} for addr in self.terminals}
        self._session_by_addr = {}
        self._polls_before_idle = {}
        self._next_worker_seq = 1
        self._next_pid = 2001

    def _update_registry(self, pid, address, argv, owner_cwd):
        data = json.loads(self.registry_path.read_text(encoding="utf-8"))
        terminals_map = data.setdefault("terminals", {})
        terminals_map[str(pid)] = make_registry_entry(pid, address, argv, owner_cwd)
        self.registry_path.write_text(json.dumps(data), encoding="utf-8")

    def run_cmd(self, argv, cwd=None, input_text=None):
        cmd = list(argv)
        self.commands.append(cmd)

        if "--continue" in cmd or "--print" in cmd:
            raise AssertionError(f"Disallowed flag in command: {cmd!r}")
        if "kanban" in cmd and any(op in cmd for op in ("assign", "unblock", "add")):
            raise AssertionError(f"Disallowed Kanban dispatch/task mutation: {cmd!r}")

        exe = cmd[0]

        if exe == self.herdr_app_exe:
            if cmd[1:] == ["ls"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"spaces": self.spaces}), stderr="")
            if "--json" in cmd:
                raise AssertionError(f"herdr-app ls must NOT pass --json: {cmd!r}")

        if exe == self.hc_exe:
            sub = cmd[1] if len(cmd) > 1 else ""
            if sub == "get" and len(cmd) >= 3:
                addr = cmd[2]
                term = self.terminals.get(addr)
                if not term:
                    return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="not found")
                if addr in self._polls_before_idle:
                    if self._polls_before_idle[addr] > 0:
                        self._polls_before_idle[addr] -= 1
                    else:
                        term["status"]["state"] = "idle"
                        self._polls_before_idle.pop(addr, None)
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(term), stderr="")

            if sub == "ls":
                return subprocess.CompletedProcess(
                    cmd, 0, stdout=json.dumps({"terminals": list(self.terminals.values())}), stderr=""
                )

            if sub == "run":
                sep = cmd.index("--")
                hc_flags = cmd[2:sep]
                if "--json" not in hc_flags:
                    raise AssertionError(f"hc run must include --json: {cmd!r}")
                child = cmd[sep + 1 :]

                def flag_val(flag):
                    idx = hc_flags.index(flag)
                    return hc_flags[idx + 1]

                parent = flag_val("--parent")
                name = flag_val("--name")
                label_kv = flag_val("--label")
                key, val = label_kv.split("=", 1)
                work_cwd = flag_val("--cwd")

                is_atlas = "agy-resume.py" in " ".join(child)
                addr = f"w-new-{self._next_worker_seq}"
                pid = self._next_pid
                self._next_worker_seq += 1
                self._next_pid += 1

                engine_app = "agy" if is_atlas else "hermes"
                model = child[child.index("--model") + 1] if "--model" in child else None

                term = {
                    "address": addr,
                    "pid": pid,
                    "parent": parent,
                    "state": "live",
                    "turn": 1,
                    "name": name,
                    "labels": {key: val},
                    "cwd": work_cwd,
                    "foreground": {"pid": pid, "cwd": work_cwd},
                    "keep": "--keep" in hc_flags,
                    "die_with_parent": "--outlive-parent" not in hc_flags,
                    "status": {"app": engine_app, "state": "working"},
                }
                self.terminals[addr] = term
                self._polls_before_idle[addr] = 1
                self._screens[addr] = {"turn": 1, "text": "Ready\n> "}

                if is_atlas:
                    self._update_registry(pid, addr, child, work_cwd)
                else:
                    sess_id = f"sess-{addr}"
                    self._session_by_addr[addr] = sess_id
                    persisted_model = self.persist_model_override or self.startup_model_override or model
                    resume_argv = [self.hermes_exe, "-p", "default", "--cli", "--resume", sess_id]
                    self._update_registry(pid, addr, resume_argv, work_cwd)
                    conn = sqlite3.connect(self.db_path)
                    try:
                        conn.execute(
                            "INSERT INTO sessions (id, model, cwd, profile_name) VALUES (?, ?, ?, ?)",
                            (sess_id, persisted_model, work_cwd, "default"),
                        )
                        conn.commit()
                    finally:
                        conn.close()

                if self.switch_space_after_first_launch and self._next_worker_seq == 2:
                    self.spaces[0]["active"] = False

                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(term), stderr="")

            if sub == "send" and len(cmd) >= 3:
                addr = cmd[2]
                prompt_text = input_text or (cmd[-1] if len(cmd) > 3 else "")
                self.prompts.append((cmd, prompt_text))
                term = self.terminals[addr]
                term["turn"] = term.get("turn", 1) + 1
                term["status"]["state"] = "done"

                scr = self._screens.setdefault(addr, {"turn": 1, "text": ""})
                scr["turn"] = term["turn"]

                model_match = re.fullmatch(r"/model\s+(\S+)\s+--provider\s+custom", prompt_text.strip())
                if model_match:
                    if not self.persist_model_override and addr in self._session_by_addr:
                        conn = sqlite3.connect(self.db_path)
                        try:
                            conn.execute(
                                "UPDATE sessions SET model = ? WHERE id = ?",
                                (model_match.group(1), self._session_by_addr[addr]),
                            )
                            conn.commit()
                        finally:
                            conn.close()
                    scr["text"] = f"{scr['text']}\nuser> {prompt_text}\nModel set.\n"
                    return subprocess.CompletedProcess(cmd, 0, stdout="sent\n", stderr="")

                ack_match = re.search(r"(ACK-[0-9a-f]+)", prompt_text)
                if self.echo_only_ack or not ack_match:
                    scr["text"] = f"{scr['text']}\nuser> {prompt_text}\nWorking...\n"
                else:
                    scr["text"] = f"{scr['text']}\nuser> {prompt_text}\n{ack_match.group(1)}\n"
                return subprocess.CompletedProcess(cmd, 0, stdout="sent\n", stderr="")

            if sub == "read" and len(cmd) >= 3:
                addr = cmd[2]
                self.reads.append(cmd)
                scr = self._screens.get(addr, {"turn": 0, "text": ""})
                if "--json" in cmd:
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=json.dumps({"address": addr, "turn": scr["turn"], "text": scr["text"]}),
                        stderr="",
                    )
                return subprocess.CompletedProcess(cmd, 0, stdout=scr["text"], stderr="")

        if exe == self.hermes_exe and len(cmd) >= 4 and cmd[1:3] == ["kanban", "boards"]:
            if cmd[3] == "list":
                if "--all" not in cmd or "--json" not in cmd:
                    raise AssertionError(f"boards list must pass --all --json: {cmd!r}")
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(self.boards), stderr="")
            if cmd[3] == "create":
                if "--workdir" in cmd:
                    raise AssertionError(f"boards create must use --default-workdir, not --workdir: {cmd!r}")
                if "--default-workdir" not in cmd:
                    raise AssertionError(f"boards create must pass --default-workdir: {cmd!r}")
                slug = cmd[4]
                workdir = cmd[cmd.index("--default-workdir") + 1]
                self.boards.append(
                    {
                        "slug": slug,
                        "default_workdir": None if self.fail_board_verify else workdir,
                        "archived": False,
                    }
                )
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"slug": slug}), stderr="")

        raise AssertionError(f"Unexpected or non-absolute command in test runtime: {cmd!r}")


class TestProjectProvision(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.team = load_module("project_team", TEAM_PATH)
        cls.mod = load_module("project_provision", PROVISION_PATH)

    def _setup_env(
        self,
        tmp_root,
        *,
        boards=None,
        extra_terminals=(),
        extra_registry=None,
        active_space=True,
        include_parent_pane=True,
        parent_in_active_tab=True,
        parent_launch_cwd=None,
        parent_root_pid=1001,
        parent_fg_pid=None,
        parent_owner_pid=1001,
        parent_of_parent=None,
    ):
        root = Path(tmp_root)
        project_dir = root / "project-src"
        project_dir.mkdir()
        sentinel = project_dir / "README.txt"
        sentinel.write_text("keep-untouched", encoding="utf-8")

        runtime_dir = root / "runtime"
        runtime_dir.mkdir()
        lock_dir = runtime_dir / "herdr-core" / "default" / "locks"
        lock_dir.mkdir(parents=True)

        hc_exe = str((runtime_dir / "hc.exe").resolve())
        herdr_app_exe = str((runtime_dir / "herdr-app.exe").resolve())
        hermes_exe = str((runtime_dir / "hermes.exe").resolve())
        agy_exe = str((runtime_dir / "agy.exe").resolve())
        py_exe = sys.executable
        wrapper_path = str((Path(__file__).resolve().parent.parent / "scripts" / "agy-resume.py").resolve())
        proj_resolved = str(project_dir.resolve())

        db_path = runtime_dir / "hermes-state.db"
        create_hermes_db(
            db_path,
            sessions=[
                {
                    "id": "sess-parent",
                    "model": "cx/gpt-6.1-terra[1m]",
                    "cwd": proj_resolved,
                    "profile_name": "default",
                }
            ],
        )

        registry_terminals = {
            str(parent_root_pid): make_registry_entry(
                parent_root_pid,
                "hermes-a",
                [hermes_exe, "-p", "default", "--cli", "--resume", "sess-parent"],
                proj_resolved,
                owner_pid=parent_owner_pid,
            )
        }
        if extra_registry:
            registry_terminals.update(extra_registry)

        registry_path = runtime_dir / "terminals.json"
        registry_path.write_text(json.dumps({"terminals": registry_terminals}), encoding="utf-8")

        active_panes = []
        inactive_panes = []
        if include_parent_pane:
            pane_obj = {"terminal": "hermes-a", "status": "working", "app": "hermes"}
            if parent_in_active_tab:
                active_panes.append(pane_obj)
            else:
                inactive_panes.append(pane_obj)

        spaces = [
            {
                "id": "sp-a",
                "active": active_space,
                "machine": None,
                "tabs": [
                    {"id": "t1", "active": True, "terminals": active_panes},
                    {"id": "t2", "active": False, "terminals": inactive_panes},
                ],
            }
        ]
        parent_term = {
            "address": "hermes-a",
            "pid": parent_root_pid,
            "parent": parent_of_parent,
            "state": "live",
            "cwd": parent_launch_cwd if parent_launch_cwd is not None else proj_resolved,
            "status": {"app": "hermes", "state": "idle"},
        }
        if parent_fg_pid is not None:
            parent_term["foreground"] = {"pid": parent_fg_pid, "cwd": proj_resolved}

        return {
            "project_dir": proj_resolved,
            "sentinel": sentinel,
            "lock_dir": str(lock_dir.resolve()),
            "db_path": str(db_path.resolve()),
            "registry_path": str(registry_path.resolve()),
            "hc_exe": hc_exe,
            "herdr_app_exe": herdr_app_exe,
            "hermes_exe": hermes_exe,
            "agy_exe": agy_exe,
            "py_exe": py_exe,
            "wrapper_path": wrapper_path,
            "spaces": spaces,
            "terminals": [parent_term, *extra_terminals],
            "boards": list(boards or ()),
        }

    def test_default_paths_use_localappdata_exact_locations(self):
        with tempfile.TemporaryDirectory() as tmp:
            local_app = str((Path(tmp) / "LocalAppData").resolve())
            with mock.patch.dict(os.environ, {"LOCALAPPDATA": local_app}):
                paths = self.mod._default_paths()
            self.assertEqual(paths["hermes_db_path"], str((Path(local_app) / "hermes" / "state.db").resolve()))
            self.assertEqual(
                paths["core_registry_path"],
                str((Path(local_app) / "herdr-core" / "default" / "terminals.json").resolve()),
            )
            self.assertIn(os.path.normcase(str((Path(local_app) / "herdr-core").resolve())), os.path.normcase(paths["lock_dir"]))
            for key in ("hc_exe", "herdr_app_exe", "hermes_exe", "agy_exe", "python_exe", "wrapper_path"):
                self.assertTrue(os.path.isabs(paths[key]), f"expected absolute path for {key}: {paths[key]!r}")

    def test_default_acp_rpc_uses_acp_subcommand_devnull_and_bounded_timeout(self):
        calls = []

        class FakeProc:
            def __init__(self, argv, **kwargs):
                calls.append((argv, kwargs))
                self.stdin = io.StringIO()
                self.stdout = io.StringIO(
                    json.dumps({"jsonrpc": "2.0", "id": 1, "result": {}}) + "\n"
                    + json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "550e8400-e29b-41d4-a716-446655440000"}}) + "\n"
                )

            def terminate(self):
                pass

            def wait(self, timeout=None):
                pass

            def kill(self):
                pass

        with mock.patch.object(subprocess, "Popen", side_effect=FakeProc):
            sid = self.mod._default_acp_rpc("C:\\agy\\agy.exe", "C:\\proj", timeout=20.0)
        self.assertEqual(sid, "550e8400-e29b-41d4-a716-446655440000")
        self.assertEqual(calls[0][0], ["C:\\agy\\agy.exe", "acp"])
        self.assertEqual(calls[0][1]["stderr"], subprocess.DEVNULL)

        # Hung stdout times out cleanly within bounded deadline.
        class HungProc:
            def __init__(self, argv, **kwargs):
                self.stdin = io.StringIO()
                self.stdout = self

            def __iter__(self):
                return self

            def __next__(self):
                import time
                time.sleep(0.2)
                raise StopIteration

            def close(self):
                pass

            def terminate(self):
                pass

            def wait(self, timeout=None):
                pass

            def kill(self):
                pass

        with mock.patch.object(subprocess, "Popen", side_effect=HungProc):
            with self.assertRaises(TimeoutError):
                self.mod._default_acp_rpc("C:\\agy\\agy.exe", "C:\\proj", timeout=0.05)

    def test_atlas_folder_trust_is_reported_without_typing(self):
        terminal = {"state": "live", "status": {
            "app": "antigravity", "state": "blocked", "kind": "permission", "msg": "Trust this folder?",
        }}
        calls = []

        def run(argv):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(terminal))

        self.assertEqual(self.mod._wait_until_ready(run, "hc", "t7", ("antigravity",), timeout=0), terminal)
        self.assertEqual(calls, [["hc", "get", "t7", "--json"]])
        terminal["status"]["msg"] = "Another permission request"
        with self.assertRaises(TimeoutError):
            self.mod._wait_until_ready(run, "hc", "t7", ("antigravity",), timeout=0)

    def test_plan_is_read_only_accepts_parent_with_different_launch_cwd_and_shim_fg_pid(self):
        with tempfile.TemporaryDirectory() as tmp:
            other_launch_dir = str((Path(tmp) / "home-launch").resolve())
            Path(other_launch_dir).mkdir()
            env = self._setup_env(
                tmp,
                parent_launch_cwd=other_launch_dir,
                parent_root_pid=1001,
                parent_fg_pid=5555,
                parent_owner_pid=5555,
            )
            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )

            summary = self.mod.plan(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                bindings={"sp-b": "other-board"},
                run_cmd=rt.run_cmd,
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                wrapper_path=env["wrapper_path"],
            )

            self.assertEqual(summary["saved_workspace"], env["project_dir"])
            self.assertEqual(len(summary["roster"]["missing"]), 5)
            for cmd in rt.commands:
                self.assertNotIn("run", cmd)
                self.assertNotIn("send", cmd)
                self.assertNotIn("create", cmd)
            serialized = json.dumps(summary)
            self.assertNotIn("secret-osc-token-xyz", serialized)
            self.assertNotIn("deadbeefmac", serialized)

    def test_apply_new_project_slash_model_before_ack_verified_db_and_exact_clis(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
                startup_model_override="default/startup-model",
            )
            acp_calls = []
            atlas_uuid = "550e8400-e29b-41d4-a716-446655440000"

            def fake_acp_rpc(agy_exe, folder):
                acp_calls.append(("initialize", agy_exe, folder))
                acp_calls.append(("session/new", agy_exe, folder))
                return atlas_uuid

            result = self.mod.apply(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                bindings={"sp-b": "other-board"},
                run_cmd=rt.run_cmd,
                acp_rpc=fake_acp_rpc,
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                lock_dir=env["lock_dir"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                python_exe=env["py_exe"],
                wrapper_path=env["wrapper_path"],
                poll_interval=0.0,
            )

            self.assertEqual(set(result["workers"].keys()), {"Athena", "Hephaestus", "Themis", "Argus", "Atlas"})
            self.assertEqual(
                acp_calls,
                [
                    ("initialize", env["agy_exe"], env["project_dir"]),
                    ("session/new", env["agy_exe"], env["project_dir"]),
                ],
            )

            # Each of the 4 Hermes workers got /model <model> --provider custom BEFORE its no-tools ACK prompt.
            self.assertEqual(len(rt.prompts), 8)
            by_role_meta = {e["role"]: e for e in self.team.ROLES}
            for idx, role_name in enumerate(("Athena", "Hephaestus", "Themis", "Argus")):
                model_prompt = rt.prompts[2 * idx][1]
                ack_prompt = rt.prompts[2 * idx + 1][1]
                self.assertEqual(model_prompt, f"/model {by_role_meta[role_name]['model']} --provider custom")
                self.assertIn(by_role_meta[role_name]["scope"], ack_prompt)
                self.assertIn(result["board"], ack_prompt)
                self.assertIn("no tools", ack_prompt.lower())

            db_sessions = read_hermes_sessions(env["db_path"])
            registry = json.loads(Path(env["registry_path"]).read_text(encoding="utf-8"))
            by_addr = {v["address"]: v for v in registry["terminals"].values()}
            for role_name in ("Athena", "Hephaestus", "Themis", "Argus"):
                addr = result["workers"][role_name]["address"]
                rec = by_addr[addr]["resume"]["words"][str(by_addr[addr]["pid"])]["record"]
                sess_id = rec["argv"][5]
                self.assertEqual(db_sessions[sess_id]["model"], by_role_meta[role_name]["model"])

    def test_apply_reuses_existing_bare_name_and_rejects_missing_registry_or_echo_only_ack(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            plan = self.team.roster_plan([], "hermes-a", env["project_dir"])
            by_role = {item["role"]: item for item in plan["missing"]}
            board_slug = self.team.board_for([], env["project_dir"])
            existing_atlas_uuid = "770e8400-e29b-41d4-a716-446655440000"

            # Bare name "Athena" with valid engine/label/parent/cwd/keep/resume is reused without forcing rename.
            existing_athena = {
                "address": "w-athena-bare",
                "pid": 1002,
                "foreground": {"pid": 1002, "cwd": env["project_dir"]},
                "parent": "hermes-a",
                "state": "live",
                "name": "Athena",
                "labels": {"personal.worker-name": "Athena - Frontend"},
                "cwd": env["project_dir"],
                "keep": True,
                "die_with_parent": False,
                "status": {"app": "hermes", "state": "idle"},
            }
            existing_atlas = {
                "address": "w-atlas-existing",
                "pid": 1003,
                "foreground": {"pid": 1003, "cwd": env["project_dir"]},
                "parent": "hermes-a",
                "state": "live",
                "name": by_role["Atlas"]["name"],
                "labels": {"personal.worker-name": "Atlas - Heavy Tasks"},
                "cwd": env["project_dir"],
                "keep": True,
                "die_with_parent": False,
                "status": {"app": "agy", "state": "idle"},
            }
            env["terminals"].extend([existing_athena, existing_atlas])
            env["boards"].append({"slug": board_slug, "default_workdir": env["project_dir"], "archived": False})
            create_hermes_db(
                env["db_path"],
                sessions=[
                    {"id": "sess-parent", "model": "cx/gpt-6.1-terra[1m]", "cwd": env["project_dir"], "profile_name": "default"},
                    {"id": "sess-bare", "model": "kn/deepseek-v4-1-flash-1214", "cwd": env["project_dir"], "profile_name": "default"},
                ],
            )
            reg_data = json.loads(Path(env["registry_path"]).read_text(encoding="utf-8"))
            reg_data["terminals"]["1002"] = make_registry_entry(
                1002,
                "w-athena-bare",
                [env["hermes_exe"], "-p", "default", "--cli", "--resume", "sess-bare"],
                env["project_dir"],
            )
            reg_data["terminals"]["1003"] = make_registry_entry(
                1003,
                "w-atlas-existing",
                [env["py_exe"], env["wrapper_path"], env["agy_exe"], existing_atlas_uuid, "--model", "gemini-4-hydrogen-high", "--effort", "high"],
                env["project_dir"],
            )
            Path(env["registry_path"]).write_text(json.dumps(reg_data), encoding="utf-8")

            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )
            result = self.mod.apply(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                run_cmd=rt.run_cmd,
                acp_rpc=lambda *_: "660e8400-e29b-41d4-a716-446655440000",
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                lock_dir=env["lock_dir"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                python_exe=env["py_exe"],
                wrapper_path=env["wrapper_path"],
                poll_interval=0.0,
            )
            self.assertEqual(result["workers"]["Athena"]["address"], "w-athena-bare")
            self.assertEqual(result["workers"]["Athena"]["name"], "Athena")
            self.assertEqual(result["workers"]["Athena"]["reused"], True)

            # Missing registry entry for existing worker -> rejected (no bypass).
            reg_missing = json.loads(Path(env["registry_path"]).read_text(encoding="utf-8"))
            reg_missing["terminals"].pop("1002")
            Path(env["registry_path"]).write_text(json.dumps(reg_missing), encoding="utf-8")
            with self.assertRaises(ValueError):
                self.mod.apply(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt.run_cmd,
                    acp_rpc=lambda *_: "660e8400-e29b-41d4-a716-446655440000",
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    lock_dir=env["lock_dir"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    python_exe=env["py_exe"],
                    wrapper_path=env["wrapper_path"],
                    poll_interval=0.0,
                )

    def test_regression_gates_ready_status_echo_ack_parent_tab_pid_wrapper_and_revalidation(self):
        # 1. _wait_until_ready rejects missing status or stuck working.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            env["terminals"].append({"address": "w-no-status", "state": "live", "status": {}})
            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )
            with self.assertRaises(TimeoutError):
                self.mod._wait_until_ready(rt.run_cmd, env["hc_exe"], "w-no-status", ("hermes",), timeout=0.0, poll_interval=0.0)

        # 2. Echoed prompt alone without standalone ACK line fails apply.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            rt_echo = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
                echo_only_ack=True,
            )
            with self.assertRaises(RuntimeError):
                self.mod.apply(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt_echo.run_cmd,
                    acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    lock_dir=env["lock_dir"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    python_exe=env["py_exe"],
                    wrapper_path=env["wrapper_path"],
                    poll_interval=0.0,
                )

        # 3. Parent in inactive tab, delegated parent, or owner PID mismatch rejected.
        for bad_kwargs in (
            {"parent_in_active_tab": False},
            {"parent_of_parent": "hermes-root"},
            {"parent_root_pid": 1001, "parent_fg_pid": 5555, "parent_owner_pid": 9999},
        ):
            with self.subTest(bad_kwargs=bad_kwargs):
                with tempfile.TemporaryDirectory() as tmp:
                    env = self._setup_env(tmp, **bad_kwargs)
                    rt = FakeRuntime(
                        spaces=env["spaces"],
                        terminals=env["terminals"],
                        boards=env["boards"],
                        db_path=env["db_path"],
                        registry_path=env["registry_path"],
                        hc_exe=env["hc_exe"],
                        herdr_app_exe=env["herdr_app_exe"],
                        hermes_exe=env["hermes_exe"],
                        project_dir=env["project_dir"],
                    )
                    with self.assertRaises(ValueError):
                        self.mod.plan(
                            env["project_dir"],
                            "sp-a",
                            "hermes-a",
                            run_cmd=rt.run_cmd,
                            hermes_db_path=env["db_path"],
                            core_registry_path=env["registry_path"],
                            hc_exe=env["hc_exe"],
                            herdr_app_exe=env["herdr_app_exe"],
                            hermes_exe=env["hermes_exe"],
                            agy_exe=env["agy_exe"],
                            wrapper_path=env["wrapper_path"],
                        )

        # 4. Mid-apply space switch stops before launching remaining workers and preserves partial worker.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            rt_switch = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
                switch_space_after_first_launch=True,
            )
            with self.assertRaises(ValueError):
                self.mod.apply(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt_switch.run_cmd,
                    acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    lock_dir=env["lock_dir"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    python_exe=env["py_exe"],
                    wrapper_path=env["wrapper_path"],
                    poll_interval=0.0,
                )
            launches = [c for c in rt_switch.commands if c[:2] == [env["hc_exe"], "run"]]
            self.assertEqual(len(launches), 1)
            self.assertIn("w-new-1", rt_switch.terminals)

        # 5. Lock conflict prevents apply with zero commands.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            lock_path = self.mod.project_lock_path(env["project_dir"], env["lock_dir"])
            Path(lock_path).parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                rt_locked = FakeRuntime(
                    spaces=env["spaces"],
                    terminals=env["terminals"],
                    boards=env["boards"],
                    db_path=env["db_path"],
                    registry_path=env["registry_path"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    project_dir=env["project_dir"],
                )
                with self.assertRaises(RuntimeError):
                    self.mod.apply(
                        env["project_dir"],
                        "sp-a",
                        "hermes-a",
                        run_cmd=rt_locked.run_cmd,
                        acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                        hermes_db_path=env["db_path"],
                        core_registry_path=env["registry_path"],
                        lock_dir=env["lock_dir"],
                        hc_exe=env["hc_exe"],
                        herdr_app_exe=env["herdr_app_exe"],
                        hermes_exe=env["hermes_exe"],
                        agy_exe=env["agy_exe"],
                        python_exe=env["py_exe"],
                        wrapper_path=env["wrapper_path"],
                    )
                self.assertEqual(rt_locked.commands, [])
            finally:
                os.close(fd)
                os.unlink(lock_path)

    def test_detect_resolves_saved_workspace_without_fallback_and_cli_prints_only_scope_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp_launch_dir = str((Path(tmp) / "TempLaunch").resolve())
            Path(temp_launch_dir).mkdir()
            env = self._setup_env(
                tmp,
                parent_launch_cwd=temp_launch_dir,
                parent_root_pid=1001,
                parent_fg_pid=5555,
                parent_owner_pid=5555,
            )
            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )

            detected = self.mod.detect(
                "sp-a",
                "hermes-a",
                bindings={"sp-b": "other-board"},
                run_cmd=rt.run_cmd,
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
            )
            self.assertEqual(
                detected,
                {
                    "space_id": "sp-a",
                    "parent": "hermes-a",
                    "folder": env["project_dir"],
                },
            )
            self.assertEqual(set(detected.keys()), {"space_id", "parent", "folder"})
            for cmd in rt.commands:
                self.assertNotIn("run", cmd)
                self.assertNotIn("send", cmd)
                self.assertNotIn("create", cmd)

            # CLI `detect <spaceId> <parent> "" <bindings-json>` outputs exact JSON keys without mutations.
            stdout_buf = io.StringIO()
            fake_defaults = {
                "hc_exe": env["hc_exe"],
                "herdr_app_exe": env["herdr_app_exe"],
                "hermes_exe": env["hermes_exe"],
                "agy_exe": env["agy_exe"],
                "python_exe": env["py_exe"],
                "wrapper_path": env["wrapper_path"],
                "hermes_db_path": env["db_path"],
                "core_registry_path": env["registry_path"],
                "lock_dir": env["lock_dir"],
            }
            with (
                mock.patch.object(self.mod, "_default_paths", return_value=fake_defaults),
                mock.patch.object(self.mod, "_default_run_cmd", side_effect=rt.run_cmd),
                mock.patch.object(sys, "stdout", stdout_buf),
            ):
                rc = self.mod.main(["detect", "sp-a", "hermes-a", "", json.dumps({"sp-b": "other-board"})])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(stdout_buf.getvalue()), detected)

            # Registry owner_cwd vs DB sessions.cwd mismatch must fail (no wrong-project or Temp fallback).
            other_dir = str((Path(tmp) / "other-project").resolve())
            Path(other_dir).mkdir()
            conn = sqlite3.connect(env["db_path"])
            try:
                conn.execute("UPDATE sessions SET cwd = ? WHERE id = ?", (other_dir, "sess-parent"))
                conn.commit()
            finally:
                conn.close()
            with self.assertRaises(ValueError):
                self.mod.detect(
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt.run_cmd,
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                )

            # Missing parent registry record fails with actionable wait/Retry/Preview error, no Temp fallback.
            Path(env["registry_path"]).write_text(json.dumps({"terminals": {}}), encoding="utf-8")
            with self.assertRaises(ValueError) as ctx_err:
                self.mod.detect(
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt.run_cmd,
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                )
            msg = str(ctx_err.exception).lower()
            self.assertIn("hermes", msg)
            self.assertTrue("retry" in msg or "preview" in msg)

    def test_apply_progress_reports_board_reused_count_stages_and_cleans_ephemeral_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            plan = self.team.roster_plan([], "hermes-a", env["project_dir"])
            by_role = {item["role"]: item for item in plan["missing"]}
            board_slug = self.team.board_for([], env["project_dir"])
            existing_atlas_uuid = "770e8400-e29b-41d4-a716-446655440000"

            env["terminals"].extend(
                [
                    {
                        "address": "w-athena-bare",
                        "pid": 1002,
                        "foreground": {"pid": 1002, "cwd": env["project_dir"]},
                        "parent": "hermes-a",
                        "state": "live",
                        "name": "Athena",
                        "labels": {"personal.worker-name": "Athena - Frontend"},
                        "cwd": env["project_dir"],
                        "keep": True,
                        "die_with_parent": False,
                        "status": {"app": "hermes", "state": "idle"},
                    },
                    {
                        "address": "w-atlas-existing",
                        "pid": 1003,
                        "foreground": {"pid": 1003, "cwd": env["project_dir"]},
                        "parent": "hermes-a",
                        "state": "live",
                        "name": by_role["Atlas"]["name"],
                        "labels": {"personal.worker-name": "Atlas - Heavy Tasks"},
                        "cwd": env["project_dir"],
                        "keep": True,
                        "die_with_parent": False,
                        "status": {"app": "agy", "state": "idle"},
                    },
                ]
            )
            create_hermes_db(
                env["db_path"],
                sessions=[
                    {"id": "sess-parent", "model": "cx/gpt-6.1-terra[1m]", "cwd": env["project_dir"], "profile_name": "default"},
                    {"id": "sess-bare", "model": "kn/deepseek-v4-1-flash-1214", "cwd": env["project_dir"], "profile_name": "default"},
                ],
            )
            reg_data = json.loads(Path(env["registry_path"]).read_text(encoding="utf-8"))
            reg_data["terminals"]["1002"] = make_registry_entry(
                1002,
                "w-athena-bare",
                [env["hermes_exe"], "-p", "default", "--cli", "--resume", "sess-bare"],
                env["project_dir"],
            )
            reg_data["terminals"]["1003"] = make_registry_entry(
                1003,
                "w-atlas-existing",
                [env["py_exe"], env["wrapper_path"], env["agy_exe"], existing_atlas_uuid, "--model", "gemini-4-hydrogen-high", "--effort", "high"],
                env["project_dir"],
            )
            Path(env["registry_path"]).write_text(json.dumps(reg_data), encoding="utf-8")

            # 1. If board fails verification, reused workers must NOT be counted as completed.
            rt_bad_board = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=[],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
                fail_board_verify=True,
            )
            fail_events = []
            with self.assertRaisesRegex(ValueError, "bound board does not match folder"):
                self.mod.apply(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    run_cmd=rt_bad_board.run_cmd,
                    acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    lock_dir=env["lock_dir"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    python_exe=env["py_exe"],
                    wrapper_path=env["wrapper_path"],
                    poll_interval=0.0,
                    progress=fail_events.append,
                )
            self.assertEqual(len(fail_events), 2)
            self.assertTrue(all(e["completed"] == 0 and e["total"] == 6 for e in fail_events))

            # 2. Successful apply with 2 reused + 3 missing: board verified -> 3/6, then 4/6, 5/6, 6/6.
            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=[{"slug": board_slug, "default_workdir": env["project_dir"], "archived": False}],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
                startup_model_override="default/startup-model",
            )
            events = []
            result = self.mod.apply(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                run_cmd=rt.run_cmd,
                acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                lock_dir=env["lock_dir"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                python_exe=env["py_exe"],
                wrapper_path=env["wrapper_path"],
                poll_interval=0.0,
                progress=events.append,
            )
            self.assertEqual(len(result["workers"]), 5)
            self.assertEqual(events[0]["completed"], 0)
            self.assertEqual(events[0]["total"], 6)
            self.assertEqual(events[1]["completed"], 0)
            self.assertEqual(events[2]["completed"], 3)
            self.assertTrue(all(e["total"] == 6 for e in events))
            self.assertEqual(events[-1]["completed"], 6)
            self.assertEqual(events[-1]["total"], 6)

            heph_events = [e for e in events if e.get("role") == "Hephaestus"]
            self.assertEqual([e["completed"] for e in heph_events], [3, 3, 3, 4])
            self.assertIn("Starting Hephaestus - Backend", heph_events[0]["message"])
            self.assertIn("Switching model", heph_events[1]["message"])
            self.assertIn("Verifying Hephaestus - Backend setup", heph_events[2]["message"])

            # 3. CLI --progress-id validation and ephemeral file lifecycle (cleans only this id).
            for bad_id in ("../evil", "A" * 24, "deadbeef", "g" * 24, "a" * 41):
                err_buf = io.StringIO()
                with mock.patch.object(sys, "stdout", err_buf):
                    rc = self.mod.main(["apply", "sp-a", "hermes-a", env["project_dir"], "--progress-id", bad_id])
                self.assertEqual(rc, 1)
                self.assertFalse(json.loads(err_buf.getvalue())["ok"])

            valid_id = "0123456789abcdef01234567"
            other_id = "fedcba9876543210fedcba98"
            expected_progress_path = (
                PROVISION_PATH.resolve().parents[2] / "data" / "project-team" / f"progress-{valid_id}.json"
            )
            self.assertEqual(self.mod._progress_file_path(valid_id), expected_progress_path)
            self.assertNotIn("mods", expected_progress_path.parts[-3:])
            other_path = self.mod._progress_file_path(other_id)
            other_path.parent.mkdir(parents=True, exist_ok=True)
            other_path.write_text('{"keep": true}', encoding="utf-8")
            seen_snapshots = []
            orig_write = self.mod._write_progress_file

            def spy_write(path, payload):
                orig_write(path, payload)
                seen_snapshots.append(json.loads(Path(path).read_text(encoding="utf-8")))

            fake_defaults = {
                "hc_exe": env["hc_exe"],
                "herdr_app_exe": env["herdr_app_exe"],
                "hermes_exe": env["hermes_exe"],
                "agy_exe": env["agy_exe"],
                "python_exe": env["py_exe"],
                "wrapper_path": env["wrapper_path"],
                "hermes_db_path": env["db_path"],
                "core_registry_path": env["registry_path"],
                "lock_dir": env["lock_dir"],
            }
            out_buf = io.StringIO()
            try:
                with (
                    mock.patch.object(self.mod, "_default_paths", return_value=fake_defaults),
                    mock.patch.object(self.mod, "_default_run_cmd", side_effect=rt.run_cmd),
                    mock.patch.object(self.mod, "_write_progress_file", side_effect=spy_write),
                    mock.patch.object(sys, "stdout", out_buf),
                ):
                    rc = self.mod.main(["apply", "sp-a", "hermes-a", env["project_dir"], "--progress-id", valid_id])
                self.assertEqual(rc, 0)
                self.assertEqual(seen_snapshots[0]["completed"], 0)
                self.assertEqual(seen_snapshots[-1]["completed"], 6)
                self.assertEqual(seen_snapshots[-1]["total"], 6)
                self.assertFalse(self.mod._progress_file_path(valid_id).exists())
                self.assertTrue(other_path.exists())
            finally:
                try:
                    other_path.unlink()
                except OSError:
                    pass

    def test_plan_and_apply_ignore_closed_space_binding_but_reject_live_inactive_space_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._setup_env(tmp)
            board_slug = self.team.board_for([], env["project_dir"])
            env["boards"].append(
                {"slug": board_slug, "default_workdir": env["project_dir"], "archived": False}
            )
            # Include a remote space entry in herdr-app ls to ensure remote IDs never count as local spaces.
            env["spaces"].append(
                {
                    "id": "vps/sp-closed",
                    "active": False,
                    "machine": "vps",
                    "tabs": [{"id": "vps/t1", "active": True, "terminals": []}],
                }
            )

            rt = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )

            # 1. Closed owner ("sp-closed" not in live spaces) -> plan reuses WIP board with zero mutations.
            summary = self.mod.plan(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                bindings={"sp-closed": board_slug, "vps/sp-closed": board_slug},
                run_cmd=rt.run_cmd,
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                wrapper_path=env["wrapper_path"],
            )
            self.assertEqual(summary["board"], board_slug)
            self.assertTrue(summary["board_exists"])
            for cmd in rt.commands:
                self.assertNotIn("run", cmd)
                self.assertNotIn("send", cmd)
                self.assertNotIn("create", cmd)

            # 2. Invalid bindings shape still rejected before/with filtering.
            with self.assertRaises(TypeError):
                self.mod.plan(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    bindings=["sp-closed"],
                    run_cmd=rt.run_cmd,
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    wrapper_path=env["wrapper_path"],
                )

            # 3. Live inactive local Space ("sp-other", active=False) owning the board -> plan & apply reject.
            env["spaces"].append(
                {
                    "id": "sp-other",
                    "active": False,
                    "machine": None,
                    "tabs": [{"id": "t-other", "active": True, "terminals": []}],
                }
            )
            with self.assertRaises(ValueError):
                self.mod.plan(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    bindings={"sp-other": board_slug},
                    run_cmd=rt.run_cmd,
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    wrapper_path=env["wrapper_path"],
                )

            rt_apply_conflict = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )
            with self.assertRaises(ValueError):
                self.mod.apply(
                    env["project_dir"],
                    "sp-a",
                    "hermes-a",
                    bindings={"sp-other": board_slug},
                    run_cmd=rt_apply_conflict.run_cmd,
                    acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                    hermes_db_path=env["db_path"],
                    core_registry_path=env["registry_path"],
                    lock_dir=env["lock_dir"],
                    hc_exe=env["hc_exe"],
                    herdr_app_exe=env["herdr_app_exe"],
                    hermes_exe=env["hermes_exe"],
                    agy_exe=env["agy_exe"],
                    python_exe=env["py_exe"],
                    wrapper_path=env["wrapper_path"],
                    poll_interval=0.0,
                )
            self.assertFalse(any(c[:2] == [env["hc_exe"], "run"] for c in rt_apply_conflict.commands))

            # 4. Also verify apply succeeds when only closed owner is in bindings.
            env["spaces"].pop()  # remove live inactive sp-other, leaving closed sp-other in bindings
            rt_apply_closed = FakeRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                db_path=env["db_path"],
                registry_path=env["registry_path"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                project_dir=env["project_dir"],
            )
            applied = self.mod.apply(
                env["project_dir"],
                "sp-a",
                "hermes-a",
                bindings={"sp-other": board_slug},
                run_cmd=rt_apply_closed.run_cmd,
                acp_rpc=lambda *_: "550e8400-e29b-41d4-a716-446655440000",
                hermes_db_path=env["db_path"],
                core_registry_path=env["registry_path"],
                lock_dir=env["lock_dir"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                agy_exe=env["agy_exe"],
                python_exe=env["py_exe"],
                wrapper_path=env["wrapper_path"],
                poll_interval=0.0,
            )
            self.assertEqual(applied["board"], board_slug)


if __name__ == "__main__":
    unittest.main()
