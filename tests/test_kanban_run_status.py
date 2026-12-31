import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
MOD_DIR = ROOT / "mods" / "kanban"
if str(MOD_DIR) not in sys.path:
    sys.path.insert(0, str(MOD_DIR))

import run_status  # noqa: E402

LOCAL_HOST = socket.gethostname()

SCHEMA_SQL = """
CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    current_run_id TEXT,
    claim_lock TEXT,
    worker_pid INTEGER,
    worker_started_at INTEGER
);
CREATE TABLE task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    status TEXT NOT NULL,
    ended_at TEXT,
    claim_lock TEXT,
    worker_pid INTEGER,
    worker_started_at INTEGER
);
CREATE TABLE task_events (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    payload TEXT
);
"""


def local_lock(suffix):
    return f"{LOCAL_HOST}:{suffix}"


def event_row(event_id, task_id, run_id, kind, payload):
    return (event_id, task_id, run_id, kind, json.dumps(payload))


def write_db(path, tasks=(), runs=(), events=(), schema_sql=SCHEMA_SQL):
    conn = sqlite3.connect(str(path))
    try:
        conn.executescript(schema_sql)
        if tasks:
            conn.executemany(
                """
                INSERT INTO tasks (id, status, current_run_id, claim_lock, worker_pid, worker_started_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                tasks,
            )
        if runs:
            conn.executemany(
                """
                INSERT INTO task_runs (id, task_id, status, ended_at, claim_lock, worker_pid, worker_started_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                runs,
            )
        if events:
            conn.executemany(
                """
                INSERT INTO task_events (id, task_id, run_id, kind, payload)
                VALUES (?, ?, ?, ?, ?)
                """,
                events,
            )
        conn.commit()
    finally:
        conn.close()


def map_probe(results):
    def probe(pid):
        return results.get(pid)

    return probe


class KanbanRunStatusTest(unittest.TestCase):
    def test_manual_flow_projects_inert_cards_and_requires_a_paired_worker_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "kanban.db"
            ids = [f"t_{n}" for n in range(16)]
            write_db(db_path, tasks=[(i, "blocked", None, None, None, None) for i in ids],
                     events=[event_row(n + 1, i, None, "blocked", {"reason": "initial_status"}) for n, i in enumerate(ids)])
            with closing(sqlite3.connect(db_path)) as db, db:
                db.executescript("""
                    ALTER TABLE tasks ADD COLUMN assignee TEXT;
                    CREATE TABLE task_comments (id INTEGER PRIMARY KEY, task_id TEXT, author TEXT, body TEXT);
                    CREATE TABLE task_links (parent_id TEXT, child_id TEXT);
                """)
                entries = {
                    "t_0": ["[herdr-flow:backlog] Awaiting approval"],
                    "t_1": ["[herdr-flow:ready] Scope verified"],
                    "t_2": ["[herdr-flow:ready] Scope verified", "[herdr-team:reserved] id=abcdef123456", "[herdr-team:delivered] id=abcdef123456"],
                    "t_3": ["[herdr-flow:ready] Scope verified", "[herdr-team:reserved] id=abcdef123456", "[herdr-team:worker] id=abcdef123456 role=Athena address=t22 turn=4", "[herdr-team:delivered] id=abcdef123456"],
                    "t_4": ["[herdr-flow:ready] Scope verified", "[herdr-flow:attention] Athena busy"],
                    "t_5": ["[herdr-flow:ready] Scope verified", "[herdr-team:reserved] id=abcdef123456", "[herdr-team:delivered] id=abcdef123456", "[herdr-team:worker] id=111111111111 role=Athena address=t22 turn=7"],
                    "t_6": ["[herdr-flow:ready] Scope verified"],
                    "t_7": ["[herdr-flow:ready] Scope verified"],
                    "t_8": ["[herdr-team:reserved] id=abcdef123456", "[herdr-team:delivered] id=abcdef123456", "[herdr-team:worker] role=Athena address=t22"],
                    "t_9": ["[herdr-flow:ready] Scope verified", "[herdr-team:reserved] id=abcdef123456", "[herdr-team:uncertain] id=abcdef123456", "[herdr-team:no-input] id=abcdef123456 No input verified"],
                }
                db.executemany("INSERT INTO task_comments(task_id,author,body) VALUES (?, 'herdr-team', ?)",
                               [(i, body) for i, bodies in entries.items() for body in bodies])
                db.execute("INSERT INTO task_links VALUES ('t_0','t_6')")
                db.execute("UPDATE tasks SET assignee='default' WHERE id='t_7'")
                db.execute("UPDATE tasks SET assignee='default' WHERE id='t_11'")
                db.execute("INSERT INTO task_events VALUES (100, 't_12', NULL, 'blocked', '{\"reason\":\"permission\"}')")
                db.execute("INSERT INTO task_comments(task_id,author,body) VALUES ('t_13','herdr-team','[herdr-flow:attention] Real validation blocker')")
                db.execute("INSERT INTO task_comments(task_id,author,body) VALUES ('t_14','herdr-team','[herdr-flow:working] Approved implementation started by Hermes')")
                db.execute("INSERT INTO task_comments(task_id,author,body) VALUES ('t_15','herdr-team','[herdr-flow:working] Approved implementation started by Hermes'), ('t_15','herdr-team','[herdr-flow:review] Final tests')")
            flow = run_status.read_team_flow(db_path)
            self.assertEqual({i: data["state"] for i, data in flow.items()}, {
                "t_0": "backlog", "t_1": "ready", "t_2": "delivered", "t_3": "accepted",
                "t_4": "attention", "t_5": "delivered", "t_6": "attention", "t_9": "ready",
                "t_10": "backlog", "t_11": "backlog", "t_13": "attention", "t_14": "working", "t_15": "review",
            })
            self.assertEqual(flow["t_3"]["worker"], "Athena")
            self.assertEqual(flow["t_4"]["reason"], "Athena busy")
            with closing(sqlite3.connect(db_path)) as db, db:
                for field in ("title", "body", "workspace_kind", "workspace_path", "result"):
                    db.execute(f"ALTER TABLE tasks ADD COLUMN {field} TEXT")
                db.execute("ALTER TABLE tasks ADD COLUMN priority INTEGER DEFAULT 0")
                db.execute("ALTER TABLE tasks ADD COLUMN created_at INTEGER DEFAULT 0")
                db.execute("UPDATE tasks SET title='QA task', workspace_kind='dir', workspace_path=?", (tmp,))
            self.assertEqual(run_status.read_board_snapshot(db_path)["flow"]["t_14"]["state"], "working")
            with closing(sqlite3.connect(db_path)) as db, db:
                db.execute("UPDATE tasks SET status='done' WHERE id='t_14'")
            snapshot = run_status.read_board_snapshot(db_path)
            self.assertNotIn("t_14", snapshot["flow"])
            self.assertEqual(next(t for t in snapshot["tasks"] if t["id"] == "t_14")["status"], "done")
            board_dir = Path(tmp) / "kanban/boards/qa-panel"
            board_dir.mkdir(parents=True)
            db_path.replace(board_dir / "kanban.db")
            meta = board_dir / "board.json"
            meta.write_text(json.dumps({"slug": "qa-panel", "default_workdir": tmp}), encoding="utf-8-sig")
            env = {"HERMES_KANBAN_HOME": tmp, "HERMES_KANBAN_DB": "", "HERMES_KANBAN_TASK": "", "HERMES_DELEGATED_CHILD_CONTEXT": ""}
            with patch.dict(os.environ, env):
                bound = run_status.read_bound_board("qa-panel")
                self.assertEqual(bound["board"], {"slug": "qa-panel", "default_workdir": tmp})
                self.assertEqual(bound["tasks"], snapshot["tasks"])
                meta.write_text('{"archived": true}', encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "archived"):
                    run_status.read_bound_board("qa-panel")
                with self.assertRaisesRegex(ValueError, "slug"):
                    run_status.read_bound_board("../qa-panel")

    def test_valid_live_dead_reused_and_inaccessible_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "kanban.db"
            tasks = [
                ("t_live", "running", "r_live", local_lock("live"), 1001, 173547890100),
                ("t_dead", "running", "r_dead", local_lock("dead"), 1002, 173547890200),
                ("t_reused", "running", "r_reused", local_lock("reused"), 1003, 173547890300),
                ("t_unknown", "running", "r_unknown", local_lock("unknown"), 1004, 173547890400),
                ("t_done", "done", "r_done", local_lock("done"), 1005, 173547890500),
            ]
            runs = [
                ("r_live", "t_live", "running", None, local_lock("live"), 1001, 173547890100),
                ("r_dead", "t_dead", "running", None, local_lock("dead"), 1002, 173547890200),
                ("r_reused", "t_reused", "running", None, local_lock("reused"), 1003, 173547890300),
                ("r_unknown", "t_unknown", "running", None, local_lock("unknown"), 1004, 173547890400),
                ("r_done", "t_done", "running", None, local_lock("done"), 1005, 173547890500),
            ]
            write_db(db_path, tasks=tasks, runs=runs)

            probe = map_probe(
                {
                    1001: 173547890100,
                    1002: 0,
                    1003: 173547899999,
                    1004: None,
                    1005: 173547890500,
                }
            )
            activity = run_status.read_activity(str(db_path), probe=probe)
            self.assertEqual(
                activity,
                {
                    "t_dead": "paused",
                    "t_reused": "paused",
                },
            )

    def test_managed_worker_lifecycle_uses_worker_bound_and_result_events(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "kanban.db"
            tasks = [
                ("t_unbound", "running", "r_unbound", local_lock("unbound"), 3001, "|173547900100"),
                ("t_bound_live", "running", "r_bound_live", local_lock("bl"), 3101, "|173547901100"),
                ("t_bound_dead", "running", "r_bound_dead", local_lock("bd"), 3201, "|173547902100"),
                ("t_result_done", "running", "r_result_done", local_lock("rd"), 3301, "|173547903100"),
                ("t_stale_events", "running", "r_stale_cur", local_lock("se-cur"), 3401, "|173547904100"),
                ("t_stale_binding_only", "running", "r_sbo_cur", local_lock("sbo"), 3501, "|173547905100"),
                ("t_foreign_binding", "running", "r_fb_cur", local_lock("fb"), 3601, "|173547906100"),
            ]
            runs = [
                ("r_unbound", "t_unbound", "running", None, local_lock("unbound"), 3001, "|173547900100"),
                ("r_bound_live", "t_bound_live", "running", None, local_lock("bl"), 3101, "|173547901100"),
                ("r_bound_dead", "t_bound_dead", "running", None, local_lock("bd"), 3201, "|173547902100"),
                ("r_result_done", "t_result_done", "running", None, local_lock("rd"), 3301, "|173547903100"),
                ("r_stale_cur", "t_stale_events", "running", None, local_lock("se-cur"), 3401, "|173547904100"),
                ("r_sbo_cur", "t_stale_binding_only", "running", None, local_lock("sbo"), 3501, "|173547905100"),
                ("r_fb_cur", "t_foreign_binding", "running", None, local_lock("fb"), 3601, "|173547906100"),
            ]
            events = [
                event_row(1, "t_bound_live", "r_bound_live", "worker_bound", {"pid": 3100, "claim_lock": local_lock("bl"), "started_at": "|173547901000"}),
                event_row(2, "t_bound_live", "r_bound_live", "worker_bound", {"pid": 3102, "claim_lock": local_lock("bl"), "started_at": "|173547901200"}),
                event_row(3, "t_bound_dead", "r_bound_dead", "worker_bound", {"pid": 3202, "claim_lock": local_lock("bd"), "started_at": "|173547902200"}),
                event_row(4, "t_result_done", "r_result_done", "worker_bound", {"pid": 3302, "claim_lock": local_lock("rd"), "started_at": "|173547903200"}),
                event_row(5, "t_result_done", "r_result_done", "worker_result", {"pid": 3302, "claim_lock": local_lock("rd")}),
                event_row(6, "t_stale_events", "r_stale_cur", "worker_bound", {"pid": 3402, "claim_lock": local_lock("se-cur"), "started_at": "|173547904200"}),
                event_row(7, "t_stale_events", "r_stale_old", "worker_bound", {"pid": 3499, "claim_lock": local_lock("se-cur"), "started_at": "|173547904900"}),
                event_row(8, "t_stale_events", "r_stale_old", "worker_result", {"pid": 3402, "claim_lock": local_lock("se-cur")}),
                event_row(9, "t_stale_events", "r_stale_cur", "worker_bound", {"pid": 3498, "claim_lock": "other-host:se-cur", "started_at": "|173547904800"}),
                event_row(10, "t_stale_events", "r_stale_cur", "worker_result", {"pid": 3402, "claim_lock": local_lock("se-other")}),
                event_row(11, "t_stale_events", "r_stale_cur", "worker_result", {"pid": 3497, "claim_lock": local_lock("se-cur")}),
                event_row(12, "t_stale_binding_only", "r_sbo_old", "worker_bound", {"pid": 3502, "claim_lock": local_lock("sbo"), "started_at": "|173547905200"}),
                event_row(13, "t_foreign_binding", "r_fb_cur", "worker_bound", {"pid": 3602, "claim_lock": "other-host:fb", "started_at": "|173547906200"}),
            ]
            write_db(db_path, tasks=tasks, runs=runs, events=events)

            probe_results = {
                3001: 173547900100,
                3100: 0,
                3101: 173547901100,
                3102: 173547901200,
                3201: 173547902100,
                3202: 0,
                3301: 173547903100,
                3302: 173547903200,
                3401: 173547904100,
                3402: 173547904200,
                3497: 0,
                3498: 0,
                3499: 0,
                3501: 173547905100,
                3502: 173547905200,
                3601: 173547906100,
                3602: 173547906200,
            }
            probed = []

            def tracking_probe(pid):
                probed.append(pid)
                return probe_results.get(pid)

            activity = run_status.read_activity(str(db_path), probe=tracking_probe)
            self.assertEqual(
                activity,
                {
                    "t_bound_live": "running",
                    "t_bound_dead": "paused",
                    "t_result_done": "paused",
                    "t_stale_events": "running",
                },
            )
            self.assertIn(3102, probed)
            self.assertIn(3202, probed)

    def test_unverified_identity_cases_are_omitted(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "kanban.db"
            tasks = [
                ("t_wrong_card", "running", "r_wrong_card", local_lock("wc"), 2001, 700001),
                ("t_ended_at", "running", "r_ended_at", local_lock("ea"), 2002, 700002),
                ("t_ended_status", "running", "r_ended_status", local_lock("es"), 2003, 700003),
                ("t_no_fp", "running", "r_no_fp", local_lock("nf"), 2004, None),
                ("t_run_no_fp", "running", "r_run_no_fp", local_lock("rnf"), 2005, 700005),
                ("t_zero_fp", "running", "r_zero_fp", local_lock("zf"), 2006, 0),
                ("t_fp_mismatch", "running", "r_fp_mismatch", local_lock("fm"), 2007, 700007),
                ("t_foreign_lock", "running", "r_foreign_lock", "other-host:fl", 2008, 700008),
                ("t_prefix_host_lock", "running", "r_prefix_host", f"{LOCAL_HOST}x:ph", 2009, 700009),
                ("t_lock_mismatch", "running", "r_lock_mismatch", local_lock("lm-a"), 2010, 700010),
                ("t_no_lock", "running", "r_no_lock", None, 2011, 700011),
                ("t_pid_mismatch", "running", "r_pid_mismatch", local_lock("pm"), 2012, 700012),
                ("t_historical_worker", "running", "r_hist_missing", local_lock("hw-cur"), 2013, 800001),
                ("t_no_current_run", "running", None, local_lock("ncr"), 2015, 900001),
            ]
            runs = [
                ("r_wrong_card", "t_other_card", "running", None, local_lock("wc"), 2001, 700001),
                ("r_ended_at", "t_ended_at", "running", "2026-12-29T12:00:00Z", local_lock("ea"), 2002, 700002),
                ("r_ended_status", "t_ended_status", "completed", None, local_lock("es"), 2003, 700003),
                ("r_no_fp", "t_no_fp", "running", None, local_lock("nf"), 2004, None),
                ("r_run_no_fp", "t_run_no_fp", "running", None, local_lock("rnf"), 2005, None),
                ("r_zero_fp", "t_zero_fp", "running", None, local_lock("zf"), 2006, 0),
                ("r_fp_mismatch", "t_fp_mismatch", "running", None, local_lock("fm"), 2007, 709999),
                ("r_foreign_lock", "t_foreign_lock", "running", None, "other-host:fl", 2008, 700008),
                ("r_prefix_host", "t_prefix_host_lock", "running", None, f"{LOCAL_HOST}x:ph", 2009, 700009),
                ("r_lock_mismatch", "t_lock_mismatch", "running", None, local_lock("lm-b"), 2010, 700010),
                ("r_no_lock", "t_no_lock", "running", None, None, 2011, 700011),
                ("r_pid_mismatch", "t_pid_mismatch", "running", None, local_lock("pm"), 2999, 700012),
                ("r_hist_old", "t_historical_worker", "running", None, local_lock("hw-old"), 2014, 800002),
                ("r_orphan", "t_no_current_run", "running", None, local_lock("ncr"), 2015, 900001),
            ]
            write_db(db_path, tasks=tasks, runs=runs)

            probe = map_probe(
                {
                    2001: 700001,
                    2002: 700002,
                    2003: 700003,
                    2004: 700004,
                    2005: 700005,
                    2006: 700006,
                    2007: 700007,
                    2008: 700008,
                    2009: 700009,
                    2010: 700010,
                    2011: 700011,
                    2012: 700012,
                    2013: 800001,
                    2014: 800002,
                    2015: 900001,
                    2999: 700012,
                }
            )
            activity = run_status.read_activity(str(db_path), probe=probe)
            self.assertEqual(activity, {})

    def test_read_failures_return_empty_dict(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)

            missing_db = tmp_dir / "missing.db"
            self.assertEqual(run_status.read_activity(str(missing_db), probe=map_probe({})), {})

            corrupt_db = tmp_dir / "corrupt.db"
            corrupt_db.write_bytes(b"not a sqlite database")
            self.assertEqual(run_status.read_activity(str(corrupt_db), probe=map_probe({})), {})

            partial_db = tmp_dir / "partial.db"
            write_db(
                partial_db,
                schema_sql="CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL);",
            )
            self.assertEqual(run_status.read_activity(str(partial_db), probe=map_probe({})), {})

    @unittest.skipUnless(sys.platform == "win32", "Win32 process_birth lifecycle test")
    def test_process_birth_win32_lifecycle(self):
        my_pid = os.getpid()
        current_birth = run_status.process_birth(my_pid)
        self.assertIsInstance(current_birth, int)
        self.assertNotIsInstance(current_birth, bool)
        self.assertGreater(current_birth, 0)
        self.assertEqual(run_status.process_birth(my_pid), current_birth)

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "kanban.db"
            write_db(
                db_path,
                tasks=[("t_self", "running", "r_self", local_lock("self"), my_pid, current_birth)],
                runs=[("r_self", "t_self", "running", None, local_lock("self"), my_pid, current_birth)],
                events=[
                    event_row(
                        1,
                        "t_self",
                        "r_self",
                        "worker_bound",
                        {
                            "pid": my_pid,
                            "claim_lock": local_lock("self"),
                            "started_at": f"|{current_birth}",
                        },
                    )
                ],
            )
            self.assertEqual(run_status.read_activity(str(db_path)), {"t_self": "running"})

        proc = subprocess.Popen(
            [sys.executable, "-c", "print('ready', flush=True); import time; time.sleep(30)"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        try:
            self.assertEqual(proc.stdout.readline().strip(), "ready")
            alive_birth = run_status.process_birth(proc.pid)
            self.assertIsInstance(alive_birth, int)
            self.assertNotIsInstance(alive_birth, bool)
            self.assertGreater(alive_birth, 0)
        finally:
            if proc.poll() is None:
                try:
                    proc.terminate()
                except ProcessLookupError:
                    pass
            proc.wait(timeout=5)
            if proc.stdout is not None:
                proc.stdout.close()

        self.assertEqual(run_status.process_birth(proc.pid), 0)


if __name__ == "__main__":
    unittest.main()
