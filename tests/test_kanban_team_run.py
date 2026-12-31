import importlib.util
import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TEAM_RUN_PATH = Path(__file__).resolve().parent.parent / "mods" / "kanban" / "team_run.py"
TEAM_PATH = Path(__file__).resolve().parent.parent / "mods" / "project-team" / "team.py"
WRAPPER_PATH = Path(__file__).resolve().parent.parent / "scripts" / "agy-resume.py"


def load_team_run():
    if not TEAM_RUN_PATH.is_file():
        raise FileNotFoundError(f"Expected module at {TEAM_RUN_PATH}")
    spec = importlib.util.spec_from_file_location("kanban_team_run", TEAM_RUN_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module spec from {TEAM_RUN_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_detail(
    *,
    task_id="t_abc123",
    status="blocked",
    comments=None,
    assignee=None,
    session_id=None,
    workspace_kind="dir",
    workspace_path=None,
    runs=None,
    events=None,
    parents=None,
):
    return {
        "task": {
            "id": task_id,
            "status": status,
            "assignee": assignee,
            "session_id": session_id,
            "workspace_kind": workspace_kind,
            "workspace_path": workspace_path,
            "title": "Sample Kanban card",
        },
        "runs": [] if runs is None else runs,
        "events": (
            [{"kind": "blocked", "payload": {"reason": "initial_status"}}]
            if events is None
            else events
        ),
        "parents": [] if parents is None else parents,
        "comments": ([{"author": "herdr-team", "body": "[herdr-flow:ready] Scope and acceptance verified"}] if comments is None else comments),
    }


class TestKanbanTeamRunCheckCard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_team_run()

    def test_originating_session_is_not_an_execution_claim(self):
        with tempfile.TemporaryDirectory() as tmp:
            detail = make_detail(session_id="originating-session", workspace_path=tmp)
            self.assertEqual(self.mod.check_card(detail, "t_abc123", tmp, {})["status"], "blocked")

    def test_only_matching_uncertain_attempt_with_no_worker_can_be_reconciled(self):
        def card(*bodies):
            return {"comments": [{"author": "herdr-team", "body": body} for body in bodies]}

        reserve = "[herdr-team:reserved] id=abcdef123456"
        uncertain = "[herdr-team:uncertain] id=abcdef123456"
        resolution = "[herdr-team:no-input] id=abcdef123456 Verified nothing was typed"
        self.mod.check_handoff_comments(card(reserve, uncertain, resolution))
        for ending in (
            [uncertain],
            [uncertain, "[herdr-team:no-input] id=123456abcdef Wrong attempt"],
            [uncertain, "[herdr-team:no-input] id=abcdef123456"],
            [uncertain, "[herdr-team:worker] id=abcdef123456 role=Athena address=t22 turn=4", resolution],
            ["[herdr-team:delivered] id=abcdef123456", resolution],
        ):
            with self.subTest(ending=ending), self.assertRaises(ValueError):
                self.mod.check_handoff_comments(card(reserve, *ending))

    def test_check_card_accepts_marked_initial_block_with_verified_folder_and_done_parents(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = str(Path(tmp).resolve())

            # 1. Unassigned initial_status blocked with no prior runs and done parent.
            d_blocked = make_detail(
                task_id="t_a1b2c3",
                status="blocked",
                workspace_path=folder,
                runs=[],
                events=[
                    {"kind": "blocked", "payload": {"reason": "manual"}},
                    {"kind": "unblocked", "payload": {}},
                    {"kind": "blocked", "payload": {"reason": "initial_status"}},
                ],
                parents=["t_0001"],
            )
            res_blocked = self.mod.check_card(d_blocked, "t_a1b2c3", folder, {"t_0001": "done"})
            self.assertEqual(res_blocked["id"], "t_a1b2c3")
            self.assertEqual(res_blocked["status"], "blocked")

    def test_check_card_rejects_non_initial_manual_blocked_and_prior_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = str(Path(tmp).resolve())
            bad_blocked_cases = [
                make_detail(
                    workspace_path=folder,
                    events=[{"kind": "blocked", "payload": {"reason": "manual"}}],
                ),
                make_detail(
                    workspace_path=folder,
                    events=[
                        {"kind": "blocked", "payload": {"reason": "initial_status"}},
                        {"kind": "blocked", "payload": {"reason": "manual"}},
                    ],
                ),
                make_detail(
                    workspace_path=folder,
                    events=[{"kind": "created", "payload": {}}],
                ),
                make_detail(
                    workspace_path=folder,
                    events=[{"kind": "blocked", "payload": {}}],
                ),
                make_detail(
                    workspace_path=folder,
                    runs=[{"id": "run-1"}],
                    events=[{"kind": "blocked", "payload": {"reason": "initial_status"}}],
                ),
            ]
            for detail in bad_blocked_cases:
                with self.subTest(detail=detail):
                    with self.assertRaises(ValueError):
                        self.mod.check_card(detail, "t_abc123", folder, {})

    def test_check_card_rejects_non_runnable_status_and_wrong_or_malformed_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = str(Path(tmp).resolve())
            for bad_status in ("triage", "running", "scheduled", "review", "done", "archived", "bogus", "", None):
                with self.subTest(bad_status=bad_status):
                    detail = make_detail(status=bad_status, workspace_path=folder)
                    with self.assertRaises(ValueError):
                        self.mod.check_card(detail, "t_abc123", folder, {})

            detail = make_detail(task_id="t_abc123", status="blocked", workspace_path=folder)
            for bad_id in ("t_other", "abc123", "t_nothex!", "", None):
                with self.subTest(bad_id=bad_id):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.check_card(detail, bad_id, folder, {})

    def test_manual_run_requires_authorized_readiness_on_an_inert_card(self):
        with tempfile.TemporaryDirectory() as tmp:
            for status, comments in (
                ("blocked", []),
                ("blocked", [{"author": "user", "body": "[herdr-flow:ready] Forged"}]),
                ("blocked", [{"author": "herdr-team", "body": "[herdr-flow:ready] "}]),
                ("blocked", [{"author": "herdr-team", "body": "[herdr-flow:ready] OK"},
                             {"author": "herdr-team", "body": "[herdr-flow:backlog] Scope changed"}]),
                ("todo", None),
                ("ready", None),
            ):
                with self.subTest(status=status, comments=comments):
                    detail = make_detail(status=status, comments=comments, workspace_path=tmp)
                    with self.assertRaises(ValueError):
                        self.mod.check_card(detail, "t_abc123", tmp, {})

    def test_check_card_rejects_undone_or_missing_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = str(Path(tmp).resolve())
            detail = make_detail(
                status="blocked",
                workspace_path=folder,
                parents=["t_de01", "t_de02"],
            )
            for dep_status in ("todo", "ready", "running", "blocked", "review", "archived", "", None):
                with self.subTest(dep_status=dep_status):
                    with self.assertRaises(ValueError):
                        self.mod.check_card(detail, "t_abc123", folder, {"t_de01": "done", "t_de02": dep_status})

            with self.assertRaises(ValueError):
                self.mod.check_card(detail, "t_abc123", folder, {"t_de01": "done"})

            bad_dep_detail = make_detail(
                status="blocked",
                workspace_path=folder,
                parents=["t_nothex"],
            )
            with self.assertRaises(ValueError):
                self.mod.check_card(bad_dep_detail, "t_abc123", folder, {"t_nothex": "done"})

    def test_check_card_rejects_unrelated_workspace_and_existing_claimant_or_assignee(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            bad_workspace_cases = [
                make_detail(status="blocked", workspace_kind="none", workspace_path=dir_a),
                make_detail(status="blocked", workspace_kind=None, workspace_path=dir_a),
                make_detail(status="blocked", workspace_kind="dir", workspace_path=dir_b),
                make_detail(status="blocked", workspace_kind="dir", workspace_path="."),
                make_detail(status="blocked", workspace_kind="dir", workspace_path=None, events=[]),
            ]
            for detail in bad_workspace_cases:
                with self.subTest(detail=detail):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.check_card(detail, "t_abc123", dir_a, {})

            claimed_cases = [
                make_detail(status="blocked", assignee="hermes", workspace_path=dir_a),
                make_detail(status="blocked", assignee="athena", workspace_path=dir_a),
                make_detail(status="blocked", runs=[{"status": "running"}], workspace_path=dir_a),
            ]
            for detail in claimed_cases:
                with self.subTest(detail=detail):
                    with self.assertRaises(ValueError):
                        self.mod.check_card(detail, "t_abc123", dir_a, {})

    def test_check_card_rejects_broken_payloads(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = str(Path(tmp).resolve())
            valid = make_detail(status="blocked", workspace_path=folder)

            broken_details = [
                None,
                [],
                "not-a-dict",
                {},
                {**valid, "task": None},
                {**valid, "task": []},
                {**valid, "runs": None},
                {**valid, "runs": "none"},
                {**valid, "events": None},
                {**valid, "events": ["bad-event"]},
                {**valid, "parents": None},
                {**valid, "parents": "t_0001"},
                {**valid, "parents": [123]},
                {**valid, "parents": [""]},
            ]
            for bad in broken_details:
                with self.subTest(bad=bad):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.check_card(bad, "t_abc123", folder, {})

            detail_with_parent = make_detail(status="blocked", workspace_path=folder, parents=["t_0001"])
            for bad_parents_map in (None, [], "bad"):
                with self.subTest(bad_parents_map=bad_parents_map):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.check_card(detail_with_parent, "t_abc123", folder, bad_parents_map)


class FakeTeamRunRuntime:
    def __init__(
        self,
        *,
        spaces,
        terminals,
        boards,
        cards,
        hc_exe,
        herdr_app_exe,
        hermes_exe,
        send_mode="deliver",
    ):
        self.spaces = spaces
        self.terminals = {t["address"]: dict(t) for t in terminals}
        self.boards = [dict(b) for b in boards]
        self.cards = {k: json.loads(json.dumps(v)) for k, v in cards.items()}
        self.hc_exe = hc_exe
        self.herdr_app_exe = herdr_app_exe
        self.hermes_exe = hermes_exe
        self.send_mode = send_mode
        self.commands = []
        self.sent = []

    def run_cmd(self, argv, cwd=None, input_text=None):
        cmd = list(argv)
        self.commands.append(cmd)

        if "--force" in cmd:
            raise AssertionError(f"Disallowed --force flag in command: {cmd!r}")
        if "kanban" in cmd and any(
            op in cmd for op in ("assign", "unblock", "promote", "claim", "edit", "create")
        ):
            raise AssertionError(f"Disallowed Kanban/gateway mutation in command: {cmd!r}")

        exe = cmd[0]
        if exe == self.herdr_app_exe and cmd[1:] == ["ls"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"spaces": self.spaces}), stderr="")

        if exe == self.hc_exe:
            sub = cmd[1] if len(cmd) > 1 else ""
            if sub == "ls":
                summary = [{k: v for k, v in term.items() if k not in ("foreground", "pid")}
                           for term in self.terminals.values()]
                return subprocess.CompletedProcess(
                    cmd, 0, stdout=json.dumps({"terminals": summary}), stderr=""
                )
            if sub == "get" and len(cmd) >= 3:
                term = self.terminals.get(cmd[2])
                if not term:
                    return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="not found")
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(term), stderr="")
            if sub == "run":
                raise AssertionError(f"team_run must never launch workers: {cmd!r}")
            if sub == "send":
                self.sent.append(cmd)
                if self.send_mode == "deliver":
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=json.dumps({"started": True, "status": "working", "turn": 2}),
                        stderr="",
                    )
                if self.send_mode == "refuse":
                    return subprocess.CompletedProcess(
                        cmd,
                        10,
                        stdout="",
                        stderr=json.dumps({"error": {"kind": "status_mismatch", "hint": "nothing was typed"}}),
                    )
                if self.send_mode == "refuse_blocked":
                    return subprocess.CompletedProcess(
                        cmd,
                        10,
                        stdout="",
                        stderr=json.dumps({"error": {"kind": "blocked", "hint": "nothing was typed"}}),
                    )
                if self.send_mode == "done_false":
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=json.dumps({"started": False, "status": "done", "turn": 0}),
                        stderr="",
                    )
                if self.send_mode == "started_null":
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=json.dumps({"started": None, "status": "done", "turn": 0}),
                        stderr="",
                    )
                if self.send_mode == "timeout":
                    raise TimeoutError("hc send timed out")
                return subprocess.CompletedProcess(cmd, 0, stdout="not-json", stderr="")

        if exe == self.hermes_exe and len(cmd) >= 2 and cmd[1] == "kanban":
            if cmd[2:5] == ["boards", "list", "--all"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(self.boards), stderr="")
            if cmd[2] == "--board" and len(cmd) >= 5:
                op = cmd[4]
                if op == "show":
                    tid = cmd[5]
                    card = self.cards.get(tid)
                    if not card:
                        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="not found")
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(card), stderr="")
                if op == "comment":
                    tid = cmd[5]
                    author = cmd[cmd.index("--author") + 1] if "--author" in cmd else None
                    body = cmd[cmd.index("--") + 1]
                    card = self.cards[tid]
                    card.setdefault("comments", []).append(
                        {"id": f"c_{len(card['comments']) + 1}", "author": author, "body": body}
                    )
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"ok": True}), stderr="")

        raise AssertionError(f"Unexpected command in FakeTeamRunRuntime: {cmd!r}")


class TestKanbanTeamRunIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_team_run()
        spec = importlib.util.spec_from_file_location("project_team", TEAM_PATH)
        cls.team = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.team)

    def _build_env(self, tmp, *, missing_roles=(), parent_state="idle", active_space=True, bound_board="proj-a"):
        root = Path(tmp)
        project_dir = root / "project-src"
        project_dir.mkdir()
        proj = str(project_dir.resolve())

        rt_dir = root / "runtime"
        rt_dir.mkdir()
        lock_dir = rt_dir / "locks"
        lock_dir.mkdir()

        hc_exe = str((rt_dir / "hc.exe").resolve())
        herdr_app_exe = str((rt_dir / "herdr-app.exe").resolve())
        hermes_exe = str((rt_dir / "hermes.exe").resolve())
        agy_exe = str((rt_dir / "agy.exe").resolve())
        py_exe = sys.executable
        wrapper_path = str(WRAPPER_PATH.resolve())

        shared_path = rt_dir / "shared.json"
        shared_map = {"sp-a": bound_board} if bound_board else {}
        shared_path.write_text(json.dumps({"personal.kanban.boards.v1": shared_map}), encoding="utf-8")

        plan = self.team.roster_plan([], "hermes-a", proj)
        by_role = {item["role"]: item for item in plan["missing"]}

        db_path = rt_dir / "hermes-state.db"
        conn = sqlite3.connect(db_path)
        try:
            conn.execute(
                "CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, cwd TEXT, profile_name TEXT)"
            )
            conn.execute(
                "INSERT INTO sessions (id, model, cwd, profile_name) VALUES (?, ?, ?, ?)",
                ("sess-parent", "cx/gpt-6.1-terra[1m]", proj, "default"),
            )
            reg_terminals = {
                "1001": {
                    "address": "hermes-a",
                    "pid": 1001,
                    "state": "live",
                    "resume": {
                        "words": {
                            "1001": {
                                "record": {
                                    "argv": [hermes_exe, "-p", "default", "--cli", "--resume", "sess-parent"],
                                    "owner_cwd": proj,
                                    "owner": {"pid": 1001},
                                }
                            }
                        }
                    },
                }
            }
            terminals = [
                {
                    "address": "hermes-a",
                    "pid": 1001,
                    "parent": None,
                    "state": "live",
                    "cwd": proj,
                    "status": {"app": "hermes", "state": parent_state},
                }
            ]
            tab_terms = [{"terminal": "hermes-a", "status": parent_state, "app": "hermes"}]

            for idx, entry in enumerate(self.team.ROLES):
                role = entry["role"]
                if role in missing_roles:
                    continue
                pid = 2001 + idx
                addr = f"w-{role.lower()}"
                terminals.append(
                    {
                        "address": addr,
                        "pid": pid,
                        "parent": "hermes-a",
                        "state": "live",
                        "name": by_role[role]["name"],
                        "labels": {"personal.worker-name": entry["display_name"]},
                        "cwd": proj,
                        "foreground": {"pid": pid, "cwd": proj},
                        "keep": True,
                        "die_with_parent": False,
                        "status": {"app": "agy" if entry["cli"] == "agy" else "hermes", "state": "idle"},
                    }
                )
                if entry["cli"] == "agy":
                    argv = [
                        py_exe,
                        wrapper_path,
                        agy_exe,
                        "550e8400-e29b-41d4-a716-446655440000",
                        "--model",
                        entry["model"],
                        "--effort",
                        entry["effort"],
                    ]
                else:
                    sid = f"sess-{role.lower()}"
                    conn.execute(
                        "INSERT INTO sessions (id, model, cwd, profile_name) VALUES (?, ?, ?, ?)",
                        (sid, entry["model"], proj, "default"),
                    )
                    argv = [hermes_exe, "-p", "default", "--cli", "--resume", sid]
                reg_terminals[str(pid)] = {
                    "address": addr,
                    "pid": pid,
                    "state": "live",
                    "resume": {
                        "words": {
                            str(pid): {
                                "record": {
                                    "argv": argv,
                                    "owner_cwd": proj,
                                    "owner": {"pid": pid},
                                }
                            }
                        }
                    },
                }
            conn.commit()
        finally:
            conn.close()

        reg_path = rt_dir / "terminals.json"
        reg_path.write_text(json.dumps({"terminals": reg_terminals}), encoding="utf-8")

        spaces = [
            {
                "id": "sp-a",
                "active": active_space,
                "machine": None,
                "tabs": [{"id": "t1", "active": True, "terminals": tab_terms}],
            }
        ]
        boards = [{"slug": "proj-a", "default_workdir": proj, "archived": False}]
        card_a = make_detail(
            task_id="t_a1b2c3",
            status="blocked",
            workspace_path=proj,
            runs=[],
            events=[{"kind": "blocked", "payload": {"reason": "initial_status"}}],
            parents=["t_0001"],
        )
        card_a["task"]["title"] = "SECRET RAW TITLE DO NOT LEAK"
        card_a["task"]["body"] = "RAW BODY SECRET"
        card_parent = make_detail(
            task_id="t_0001",
            status="done",
            workspace_path=proj,
            events=[],
        )

        return {
            "proj": proj,
            "shared_path": str(shared_path),
            "db_path": str(db_path),
            "reg_path": str(reg_path),
            "lock_dir": str(lock_dir),
            "hc_exe": hc_exe,
            "herdr_app_exe": herdr_app_exe,
            "hermes_exe": hermes_exe,
            "agy_exe": agy_exe,
            "wrapper_path": wrapper_path,
            "spaces": spaces,
            "terminals": terminals,
            "boards": boards,
            "cards": {"t_a1b2c3": card_a, "t_0001": card_parent},
        }

    def _call_run_card(self, env, rt, space_id="sp-a", board="proj-a", task_id="t_a1b2c3"):
        return self.mod.run_card(
            space_id,
            board,
            task_id,
            run_cmd=rt.run_cmd,
            shared_path=env["shared_path"],
            hermes_db_path=env["db_path"],
            core_registry_path=env["reg_path"],
            lock_dir=env["lock_dir"],
            hc_exe=env["hc_exe"],
            herdr_app_exe=env["herdr_app_exe"],
            hermes_exe=env["hermes_exe"],
            agy_exe=env["agy_exe"],
            wrapper_path=env["wrapper_path"],
        )

    def test_run_card_checks_recovered_worker_workspace_and_live_resume_owner(self):
        for correct_workspace, correct_owner in ((True, True), (False, True), (True, False), (None, True)):
            with self.subTest(workspace=correct_workspace, owner=correct_owner), tempfile.TemporaryDirectory() as tmp:
                env = self._build_env(tmp)
                athena = next(t for t in env["terminals"] if t["address"] == "w-athena")
                outside = Path(tmp) / "old-launch"
                outside.mkdir()
                athena["cwd"] = str(outside) if correct_workspace else env["proj"]
                athena["foreground"] = {"cwd": env["proj"] if correct_workspace else str(outside), "pid": athena["pid"]}
                if correct_workspace is None:
                    del athena["foreground"]["cwd"]
                if not correct_owner:
                    path = Path(env["reg_path"])
                    saved = json.loads(path.read_text(encoding="utf-8"))
                    pid = str(athena["pid"])
                    saved["terminals"][pid]["resume"]["words"][pid]["record"]["owner"]["pid"] = 9999
                    path.write_text(json.dumps(saved), encoding="utf-8")
                rt = FakeTeamRunRuntime(
                    spaces=env["spaces"], terminals=env["terminals"], boards=env["boards"], cards=env["cards"],
                    hc_exe=env["hc_exe"], herdr_app_exe=env["herdr_app_exe"], hermes_exe=env["hermes_exe"],
                )
                if correct_workspace and correct_owner:
                    self.assertEqual(self._call_run_card(env, rt)["status"], "delivered")
                    self.assertEqual(len(rt.sent), 1)
                else:
                    message = "workspace" if not correct_workspace else "owner"
                    with self.assertRaisesRegex(ValueError, message):
                        self._call_run_card(env, rt)
                    self.assertFalse(rt.sent)
                    self.assertFalse(any("comment" in cmd for cmd in rt.commands))

    def test_run_card_happy_path_cli_exact_idle_target_safe_prompt_and_duplicate_rejection(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp)
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                send_mode="deliver",
            )
            fake_defaults = {
                "hc_exe": env["hc_exe"],
                "herdr_app_exe": env["herdr_app_exe"],
                "hermes_exe": env["hermes_exe"],
                "agy_exe": env["agy_exe"],
                "python_exe": sys.executable,
                "wrapper_path": env["wrapper_path"],
                "hermes_db_path": env["db_path"],
                "core_registry_path": env["reg_path"],
                "lock_dir": env["lock_dir"],
            }
            out_buf = io.StringIO()
            with (
                mock.patch.object(self.mod.provision, "_default_paths", return_value=fake_defaults),
                mock.patch.object(self.mod.provision, "_default_run_cmd", side_effect=rt.run_cmd),
                mock.patch.object(self.mod, "_default_shared_path", return_value=Path(env["shared_path"])),
                mock.patch.object(sys, "stdout", out_buf),
            ):
                rc = self.mod.main(["sp-a", "proj-a", "t_a1b2c3"])
            self.assertEqual(rc, 0)
            res = json.loads(out_buf.getvalue())
            self.assertEqual(res["ok"], True)
            self.assertEqual(res["status"], "delivered")
            self.assertEqual(res["parent"], "hermes-a")
            self.assertEqual(res["board"], "proj-a")
            self.assertEqual(res["task_id"], "t_a1b2c3")

            self.assertEqual(len(rt.sent), 1)
            send_cmd = rt.sent[0]
            self.assertEqual(send_cmd[:5], [env["hc_exe"], "send", "--json", "--if", "idle"])
            self.assertEqual(send_cmd[5], "hermes-a")
            prompt = send_cmd[6]
            self.assertIn("t_a1b2c3", prompt)
            self.assertIn("proj-a", prompt)
            self.assertIn(env["proj"], prompt)
            self.assertIn("w-athena", prompt)
            self.assertIn("w-atlas", prompt)
            handoff_id = res["handoff_id"]
            self.assertIn(f"[herdr-team:worker] id={handoff_id} role=<role> address=<address> turn=<turn>", prompt)
            self.assertIn("[herdr-flow:attention]", prompt)
            self.assertIn("one primary owner", prompt)
            self.assertIn("independent read-only review", prompt)
            self.assertIn("Do not start another card", prompt)
            self.assertIn("hc get <address> --json", prompt)
            self.assertIn("never launch new workers", prompt.lower())
            self.assertNotIn("SECRET RAW TITLE DO NOT LEAK", prompt)
            self.assertNotIn("RAW BODY SECRET", prompt)

            comments = res["detail"]["comments"][1:]
            self.assertEqual(len(comments), 2)
            self.assertEqual(comments[0]["author"], "herdr-team")
            self.assertIn("[herdr-team:reserved]", comments[0]["body"])
            self.assertEqual(comments[1]["author"], "herdr-team")
            self.assertIn("[herdr-team:delivered]", comments[1]["body"])

            # Duplicate handoff on already-delivered card is rejected before commenting or sending.
            cmds_before = len(rt.commands)
            with self.assertRaises(ValueError):
                self._call_run_card(env, rt)
            self.assertEqual(len(rt.sent), 1)
            self.assertFalse(any("comment" in c for c in rt.commands[cmds_before:]))

    def test_run_card_uses_normal_send_when_parent_done_and_rejects_non_runnable_parent_states(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp, parent_state="done")
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                send_mode="deliver",
            )
            res = self._call_run_card(env, rt)
            self.assertEqual(res["ok"], True)
            self.assertEqual(res["status"], "delivered")
            self.assertEqual(rt.sent[0][:4], [env["hc_exe"], "send", "--json", "hermes-a"])
            self.assertNotIn("--if", rt.sent[0])
            self.assertNotIn("--force", rt.sent[0])

        for bad_state in ("working", "blocked", "error"):
            with self.subTest(bad_state=bad_state):
                with tempfile.TemporaryDirectory() as tmp:
                    env = self._build_env(tmp, parent_state=bad_state)
                    rt = FakeTeamRunRuntime(
                        spaces=env["spaces"],
                        terminals=env["terminals"],
                        boards=env["boards"],
                        cards=env["cards"],
                        hc_exe=env["hc_exe"],
                        herdr_app_exe=env["herdr_app_exe"],
                        hermes_exe=env["hermes_exe"],
                    )
                    with self.assertRaises(ValueError):
                        self._call_run_card(env, rt)
                    self.assertEqual(rt.sent, [])

    def test_run_card_rejects_wrong_scope_missing_worker_and_busy_parent(self):
        # 1. Wrong/unbound board in shared.json.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp, bound_board="other-board")
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            with self.assertRaises(ValueError):
                self._call_run_card(env, rt)
            self.assertEqual(rt.sent, [])

        # 2. Inactive space.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp, active_space=False)
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            with self.assertRaises(ValueError):
                self._call_run_card(env, rt)
            self.assertEqual(rt.sent, [])

        # 3. Missing specialist worker.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp, missing_roles=("Atlas",))
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            with self.assertRaises(ValueError):
                self._call_run_card(env, rt)
            self.assertEqual(rt.sent, [])

        # 4. Busy parent (not idle/done).
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp, parent_state="working")
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            with self.assertRaises(ValueError):
                self._call_run_card(env, rt)
            self.assertEqual(rt.sent, [])

    def test_run_card_refusal_allows_retry_while_uncertain_and_open_reserved_block_retry(self):
        # 1. Definite send refusal before input records [herdr-team:refused] and permits retry.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp)
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
                send_mode="refuse",
            )
            refused = self._call_run_card(env, rt)
            self.assertEqual(refused["ok"], False)
            self.assertEqual(refused["status"], "refused")
            self.assertEqual(refused["retryable"], True)
            self.assertIn("[herdr-team:refused]", refused["detail"]["comments"][-1]["body"])

            # Retry once parent becomes idle -> succeeds cleanly.
            rt.send_mode = "deliver"
            retried = self._call_run_card(env, rt)
            self.assertEqual(retried["ok"], True)
            self.assertEqual(retried["status"], "delivered")
            self.assertEqual(len(rt.sent), 2)

        # 2. Uncertain delivery (done/started=false, started=null, or timeout) never auto-retries.
        for uncertain_mode in ("done_false", "started_null", "timeout"):
            with self.subTest(uncertain_mode=uncertain_mode):
                with tempfile.TemporaryDirectory() as tmp:
                    env = self._build_env(tmp)
                    rt = FakeTeamRunRuntime(
                        spaces=env["spaces"],
                        terminals=env["terminals"],
                        boards=env["boards"],
                        cards=env["cards"],
                        hc_exe=env["hc_exe"],
                        herdr_app_exe=env["herdr_app_exe"],
                        hermes_exe=env["hermes_exe"],
                        send_mode=uncertain_mode,
                    )
                    uncertain = self._call_run_card(env, rt)
                    self.assertEqual(uncertain["ok"], False)
                    self.assertEqual(uncertain["status"], "uncertain")
                    self.assertEqual(uncertain["retryable"], False)
                    self.assertIn("[herdr-team:uncertain]", uncertain["detail"]["comments"][-1]["body"])

                    rt.send_mode = "deliver"
                    with self.assertRaises(ValueError):
                        self._call_run_card(env, rt)
                    self.assertEqual(len(rt.sent), 1)

        # 3. Marker pairing: [herdr-team:worker] allowed, unpaired/arbitrary markers rejected, open reserved blocks retry.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp)
            env["cards"]["t_a1b2c3"]["comments"] += [
                {"id": "c_0", "author": "herdr-team", "body": "[herdr-team:reserved] id=abcd1234"},
                {"id": "c_1", "author": "herdr-team", "body": "[herdr-team:refused] id=abcd1234"},
                {"id": "c_2", "author": "herdr-team", "body": "[herdr-team:worker] role=Athena address=w-athena"},
            ]
            rt = FakeTeamRunRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            ok_after_refused = self._call_run_card(env, rt)
            self.assertEqual(ok_after_refused["status"], "delivered")

            for bad_comments in (
                [{"id": "c_0", "author": "herdr-team", "body": "[herdr-team:reserved] id=old12345"}],
                [{"id": "c_0", "author": "herdr-team", "body": "[herdr-team:reserved] id=old12345"}, {"id": "c_1", "author": "herdr-team", "body": "[herdr-team:refused] id=other999"}],
                [{"id": "c_0", "author": "herdr-team", "body": "[herdr-team:completed] id=old12345"}],
            ):
                with self.subTest(bad_comments=bad_comments):
                    self.assertRaises(ValueError, self.mod.check_handoff_comments, {"comments": bad_comments})

        # 4. Post-reservation saved parent session mismatch triggers precheck [herdr-team:refused] without calling hc send.
        with tempfile.TemporaryDirectory() as tmp:
            env = self._build_env(tmp)

            class SessionSwitchRuntime(FakeTeamRunRuntime):
                def run_cmd(self, argv, cwd=None, input_text=None):
                    out = super().run_cmd(argv, cwd=cwd, input_text=input_text)
                    if "comment" in argv and "[herdr-team:reserved]" in " ".join(argv):
                        reg = json.loads(Path(env["reg_path"]).read_text(encoding="utf-8"))
                        reg["terminals"]["1001"]["resume"]["words"]["1001"]["record"]["argv"][-1] = "sess-missing"
                        Path(env["reg_path"]).write_text(json.dumps(reg), encoding="utf-8")
                    return out

            rt_sw = SessionSwitchRuntime(
                spaces=env["spaces"],
                terminals=env["terminals"],
                boards=env["boards"],
                cards=env["cards"],
                hc_exe=env["hc_exe"],
                herdr_app_exe=env["herdr_app_exe"],
                hermes_exe=env["hermes_exe"],
            )
            sw_res = self._call_run_card(env, rt_sw)
            self.assertEqual(sw_res["ok"], False)
            self.assertEqual(sw_res["status"], "refused")
            self.assertEqual(sw_res["retryable"], True)
            self.assertEqual(rt_sw.sent, [])
            self.assertIn("[herdr-team:refused]", sw_res["detail"]["comments"][-1]["body"])


if __name__ == "__main__":
    unittest.main()
