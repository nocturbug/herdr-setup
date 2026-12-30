import importlib.util
import re
import tempfile
import unittest
from pathlib import Path

TEAM_PATH = Path(__file__).resolve().parent.parent / "mods" / "project-team" / "team.py"
EXPECTED_ROLES = ["Athena", "Hephaestus", "Themis", "Argus", "Atlas"]
BOARD_SLUG_RE = re.compile(r"^project-[a-z0-9]+(?:-[a-z0-9]+)*$")


def load_team_module():
    if not TEAM_PATH.is_file():
        raise FileNotFoundError(f"Expected module at {TEAM_PATH}")
    spec = importlib.util.spec_from_file_location("project_team", TEAM_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module spec from {TEAM_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TestProjectTeam(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_team_module()

    def test_roles_define_five_entries_and_readme_mapping(self):
        roles = self.mod.ROLES
        self.assertEqual(len(roles), 5)
        self.assertEqual([entry["role"] for entry in roles], EXPECTED_ROLES)

        by_role = {entry["role"]: entry for entry in roles}
        expected_display_names = {
            "Athena": "Athena - Frontend",
            "Hephaestus": "Hephaestus - Backend",
            "Themis": "Themis - Code Review",
            "Argus": "Argus - Debug",
            "Atlas": "Atlas - Heavy Tasks",
        }
        for role_name in EXPECTED_ROLES:
            entry = by_role[role_name]
            self.assertEqual(entry.get("display_name"), expected_display_names[role_name])
            self.assertIsInstance(entry.get("model"), str)
            self.assertTrue(entry["model"].strip(), f"expected non-empty model for {role_name}")
            self.assertIsInstance(entry.get("scope"), str)
            self.assertTrue(entry["scope"].strip(), f"expected non-empty scope for {role_name}")

        self.assertIn("frontend", by_role["Athena"]["scope"].lower())
        self.assertIn("backend", by_role["Hephaestus"]["scope"].lower())
        self.assertIn("review", by_role["Themis"]["scope"].lower())
        self.assertIn("debug", by_role["Argus"]["scope"].lower())
        atlas_desc = f"{by_role['Atlas']['scope']} {by_role['Atlas'].get('cli', '')} {by_role['Atlas']['model']}".lower()
        self.assertTrue(
            "heavy" in atlas_desc or "agy" in atlas_desc,
            f"expected Atlas mapped to heavy/AGY per README, got {by_role['Atlas']!r}",
        )

    def test_canonical_path_resolves_existing_dir_and_rejects_non_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sub = root / "proj" / "nested"
            sub.mkdir(parents=True)
            dotdot = sub / ".."
            file_path = root / "not-a-dir.txt"
            file_path.write_text("hello", encoding="utf-8")
            missing = root / "does-not-exist"

            expected = str((root / "proj").resolve())
            self.assertEqual(self.mod.canonical_path(str(dotdot)), expected)
            self.assertEqual(self.mod.canonical_path(dotdot), expected)
            self.assertTrue(Path(expected).is_absolute())

            for bad in [
                file_path,
                str(file_path),
                missing,
                str(missing),
                ".",
                "proj",
                "./proj",
                Path("proj"),
                "",
                "   ",
                None,
            ]:
                with self.subTest(bad=bad):
                    with self.assertRaises((ValueError, TypeError, OSError)):
                        self.mod.canonical_path(bad)

    def test_board_for_matches_existing_ignores_archived_and_default_and_handles_collisions(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            boards = [
                {"slug": "default", "default_workdir": dir_a, "archived": False},
                {"slug": "old-archived", "default_workdir": dir_a, "archived": True},
                {"slug": "other-proj", "default_workdir": dir_b, "archived": False},
                {"slug": "alpha-proj", "default_workdir": dir_a, "archived": False},
            ]
            self.assertEqual(self.mod.board_for(boards, dir_a), "alpha-proj")
            self.assertEqual(self.mod.board_for(boards, dir_a, bound="alpha-proj"), "alpha-proj")

            # New project (no matching non-archived non-default board) picks deterministic project-<hash>.
            with tempfile.TemporaryDirectory() as tmp_new:
                dir_new = str(Path(tmp_new).resolve())
                slug_1 = self.mod.board_for(boards, dir_new)
                slug_2 = self.mod.board_for(boards, dir_new)
                self.assertEqual(slug_1, slug_2)
                self.assertRegex(slug_1, BOARD_SLUG_RE)
                self.assertNotIn(slug_1, {b["slug"] for b in boards})

                # Collision with an existing slug pointing elsewhere must pick another valid project-<hash> slug.
                colliding_boards = boards + [
                    {"slug": slug_1, "default_workdir": dir_b, "archived": False},
                ]
                slug_avoided = self.mod.board_for(colliding_boards, dir_new)
                self.assertRegex(slug_avoided, BOARD_SLUG_RE)
                self.assertNotEqual(slug_avoided, slug_1)
                self.assertNotIn(slug_avoided, {b["slug"] for b in colliding_boards})

    def test_board_for_rejects_ambiguous_and_bound_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            ambiguous_boards = [
                {"slug": "board-one", "default_workdir": dir_a, "archived": False},
                {"slug": "board-two", "default_workdir": dir_a, "archived": False},
            ]
            with self.assertRaises(ValueError):
                self.mod.board_for(ambiguous_boards, dir_a)

            boards = [
                {"slug": "proj-a", "default_workdir": dir_a, "archived": False},
                {"slug": "proj-b", "default_workdir": dir_b, "archived": False},
            ]
            # Bound slug points to a different project's board.
            with self.assertRaises(ValueError):
                self.mod.board_for(boards, dir_a, bound="proj-b")
            # Raw relative default_workdir and raw relative folder are rejected / never matched.
            boards_with_relative = [
                {"slug": "rel-board", "default_workdir": ".", "archived": False},
            ]
            rel_slug = self.mod.board_for(boards_with_relative, dir_a)
            self.assertNotEqual(rel_slug, "rel-board")
            self.assertRegex(rel_slug, BOARD_SLUG_RE)
            with self.assertRaises(ValueError):
                self.mod.board_for(boards, ".")

            # Bound slug does not exist for a new project without a matching board.
            with tempfile.TemporaryDirectory() as tmp_c:
                dir_c = str(Path(tmp_c).resolve())
                with self.assertRaises(ValueError):
                    self.mod.board_for(boards, dir_c, bound="proj-a")
                with self.assertRaises(ValueError):
                    self.mod.board_for(boards, dir_c, bound="default")

    def test_roster_plan_new_project_and_round_trip_wip(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            # New project: all 5 roles missing, deterministic unique names <= 32 chars.
            plan_new = self.mod.roster_plan([], "hermes-a", dir_a)
            plan_new_repeat = self.mod.roster_plan([], "hermes-a", dir_a)
            self.assertEqual(plan_new, plan_new_repeat)
            self.assertEqual(plan_new["existing"], {})
            self.assertEqual([item["role"] for item in plan_new["missing"]], EXPECTED_ROLES)

            names_a = [item["name"] for item in plan_new["missing"]]
            self.assertEqual(len(set(names_a)), 5)
            for item in plan_new["missing"]:
                self.assertIsInstance(item["name"], str)
                self.assertTrue(1 <= len(item["name"]) <= 32)
                self.assertTrue(item.get("model"))

            # Different project folder produces distinct deterministic worker names.
            plan_other_proj = self.mod.roster_plan([], "hermes-b", dir_b)
            names_b = [item["name"] for item in plan_other_proj["missing"]]
            self.assertTrue(set(names_a).isdisjoint(set(names_b)))

            # Same project folder with a different parent also produces distinct unique worker names.
            plan_same_dir_other_parent = self.mod.roster_plan([], "hermes-other", dir_a)
            names_other_parent = [item["name"] for item in plan_same_dir_other_parent["missing"]]
            self.assertTrue(set(names_a).isdisjoint(set(names_other_parent)))

            # WIP project: recognize exact display, bare, legacy, and generated names; ignore "Athena - unrelated".
            wip_children = [
                {
                    "address": "w-athena",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "generic-athena",
                    "labels": {"personal.worker-name": "Athena - Frontend"},
                    "cwd": dir_a,
                },
                {
                    "address": "w-hephaestus",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "herdr-forge-backend",
                    "cwd": dir_a,
                },
                {
                    "address": "w-themis",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "generic-child",
                    "labels": {"personal.worker-name": "Themis"},
                    "cwd": dir_a,
                },
                {
                    "address": "w-argus",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": plan_new["missing"][3]["name"],
                    "cwd": dir_a,
                },
                {
                    "address": "w-unrelated-suffix",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "Athena - unrelated",
                    "labels": {"personal.worker-name": "Athena - unrelated"},
                    "cwd": dir_b,
                },
                # Same role name in another project / under another parent must never be reused or cause error.
                {
                    "address": "w-other-parent-same-folder",
                    "parent": "hermes-other",
                    "state": "live",
                    "name": "Athena",
                    "cwd": dir_a,
                },
                {
                    "address": "w-other-parent-other-folder",
                    "parent": "hermes-other",
                    "state": "live",
                    "name": "Hephaestus",
                    "labels": {"personal.worker-name": "Hephaestus"},
                    "cwd": dir_b,
                },
            ]
            plan_wip = self.mod.roster_plan(wip_children, "hermes-a", dir_a)
            self.assertEqual(set(plan_wip["existing"].keys()), {"Athena", "Hephaestus", "Themis", "Argus"})
            self.assertEqual(plan_wip["existing"]["Athena"]["address"], "w-athena")
            self.assertEqual(plan_wip["existing"]["Hephaestus"]["address"], "w-hephaestus")
            self.assertEqual(plan_wip["existing"]["Themis"]["address"], "w-themis")
            self.assertEqual(plan_wip["existing"]["Argus"]["address"], "w-argus")
            self.assertEqual(
                [item["role"] for item in plan_wip["missing"]],
                ["Atlas"],
            )

            # Complete project with all generated names yields no missing roles.
            complete_children = [
                {
                    "address": f"w-{idx}",
                    "parent": "hermes-a",
                    "state": "live",
                    "labels": {"personal.worker-name": item["name"]},
                    "cwd": dir_a,
                }
                for idx, item in enumerate(plan_new["missing"])
            ]
            plan_complete = self.mod.roster_plan(complete_children, "hermes-a", dir_a)
            self.assertEqual(set(plan_complete["existing"].keys()), set(EXPECTED_ROLES))
            self.assertEqual(plan_complete["missing"], [])

    def test_roster_plan_rejects_duplicate_and_wrong_workspace_matching_roles(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            # Duplicate role under same parent (one by name, one by personal.worker-name).
            duplicate_children = [
                {
                    "address": "w-1",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "Athena",
                    "cwd": dir_a,
                },
                {
                    "address": "w-2",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "helper-2",
                    "labels": {"personal.worker-name": "Athena"},
                    "cwd": dir_a,
                },
            ]
            with self.assertRaises(ValueError):
                self.mod.roster_plan(duplicate_children, "hermes-a", dir_a)

            # Matching role under same parent but pointing to wrong workspace folder.
            wrong_workspace_children = [
                {
                    "address": "w-wrong",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "Hephaestus",
                    "cwd": dir_b,
                },
            ]
            with self.assertRaises(ValueError):
                self.mod.roster_plan(wrong_workspace_children, "hermes-a", dir_a)

            # Matching role under same parent with missing/unverified or raw relative workspace field.
            unverified_workspace_children = [
                {
                    "address": "w-nocwd",
                    "parent": "hermes-a",
                    "state": "live",
                    "labels": {"personal.worker-name": "Argus"},
                },
            ]
            with self.assertRaises(ValueError):
                self.mod.roster_plan(unverified_workspace_children, "hermes-a", dir_a)

            relative_workspace_children = [
                {
                    "address": "w-relcwd",
                    "parent": "hermes-a",
                    "state": "live",
                    "name": "Athena",
                    "cwd": ".",
                },
            ]
            with self.assertRaises(ValueError):
                self.mod.roster_plan(relative_workspace_children, "hermes-a", dir_a)
            with self.assertRaises(ValueError):
                self.mod.roster_plan([], "hermes-a", ".")

    def test_plan_scope_returns_board_and_roster_and_rejects_conflicts_and_invalid_ids(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            boards = [
                {"slug": "proj-a", "default_workdir": dir_a, "archived": False},
                {"slug": "proj-b", "default_workdir": dir_b, "archived": False},
            ]
            children = [
                {
                    "address": "w-athena",
                    "parent": "hermes-a",
                    "state": "live",
                    "labels": {"personal.worker-name": "Athena - Frontend"},
                    "cwd": dir_a,
                },
            ]
            bindings = {"sp-b": "proj-b"}

            scoped = self.mod.plan_scope("sp-a", "hermes-a", dir_a, boards, children, "proj-a", bindings)
            self.assertEqual(scoped["board"], "proj-a")
            self.assertEqual(set(scoped["roster"]["existing"].keys()), {"Athena"})
            self.assertEqual(
                [item["role"] for item in scoped["roster"]["missing"]],
                ["Hephaestus", "Themis", "Argus", "Atlas"],
            )

            # New project without existing board or bound slug allocates deterministic board + full roster.
            with tempfile.TemporaryDirectory() as tmp_new:
                dir_new = str(Path(tmp_new).resolve())
                new_scoped = self.mod.plan_scope("sp-new", "hermes-new", dir_new, boards, [], None, bindings)
                self.assertRegex(new_scoped["board"], BOARD_SLUG_RE)
                self.assertEqual(new_scoped["roster"]["existing"], {})
                self.assertEqual([item["role"] for item in new_scoped["roster"]["missing"]], EXPECTED_ROLES)

            # Reject board already bound to another space.
            with self.assertRaises(ValueError):
                self.mod.plan_scope(
                    "sp-a",
                    "hermes-a",
                    dir_a,
                    boards,
                    children,
                    "proj-a",
                    {"sp-other": "proj-a"},
                )

            # Reject invalid local space_id or terminal parent ID (empty, whitespace, remote '/', None).
            for bad_space in ["", "   ", "vps/sp-a", None]:
                with self.subTest(bad_space=bad_space):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.plan_scope(bad_space, "hermes-a", dir_a, boards, children, None, bindings)

            for bad_parent in ["", "   ", "vps/hermes-a", None]:
                with self.subTest(bad_parent=bad_parent):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.plan_scope("sp-a", bad_parent, dir_a, boards, children, None, bindings)

            # Reject bound mismatch, bound-vs-bindings mismatch, relative folder, and workspace/role mismatch.
            with self.assertRaises(ValueError):
                self.mod.plan_scope("sp-a", "hermes-a", dir_a, boards, children, "proj-b", bindings)
            with self.assertRaises(ValueError):
                self.mod.plan_scope("sp-a", "hermes-a", dir_a, boards, children, "proj-a", {"sp-a": "proj-other"})
            with self.assertRaises(ValueError):
                self.mod.plan_scope("sp-a", "hermes-a", ".", boards, children, None, bindings)
            with self.assertRaises(ValueError):
                self.mod.plan_scope(
                    "sp-a",
                    "hermes-a",
                    dir_a,
                    boards,
                    [
                        {
                            "address": "w-bad-ws",
                            "parent": "hermes-a",
                            "state": "live",
                            "name": "Themis",
                            "cwd": dir_b,
                        },
                    ],
                    "proj-a",
                    bindings,
                )

    def test_build_launch_hermes_and_atlas_contracts(self):
        with tempfile.TemporaryDirectory() as tmp_a:
            dir_a = str(Path(tmp_a).resolve())
            hermes_exe = str((Path(tmp_a) / "hermes.exe").resolve())
            agy_exe = str((Path(tmp_a) / "agy.exe").resolve())
            py_exe = str((Path(tmp_a) / "python.exe").resolve())
            wrapper_py = str((Path(tmp_a) / "agy-resume.py").resolve())
            conv_uuid = "550e8400-e29b-41d4-a716-446655440000"

            plan = self.mod.roster_plan([], "hermes-a", dir_a)
            expected_by_role = {item["role"]: item for item in plan["missing"]}
            by_role_meta = {entry["role"]: entry for entry in self.mod.ROLES}

            def assert_pair(tokens, flag, value):
                for idx in range(len(tokens) - 1):
                    if tokens[idx] == flag and tokens[idx + 1] == value:
                        return
                self.fail(f"Expected pair [{flag!r}, {value!r}] in {tokens!r}")

            for role_name in ("Athena", "Hephaestus", "Themis", "Argus"):
                with self.subTest(role=role_name):
                    argv = self.mod.build_launch(
                        role_name,
                        "hermes-a",
                        dir_a,
                        hermes_exe,
                        agy_exe,
                        py_exe,
                        wrapper_py,
                    )
                    self.assertNotIn("--continue", argv)
                    self.assertNotIn("--print", argv)
                    sep = argv.index("--")
                    hc_part = argv[:sep]
                    cmd_part = argv[sep + 1 :]

                    self.assertEqual(hc_part[:2], ["hc", "run"])
                    for flag in ("--bg", "--keep", "--outlive-parent", "--no-notify"):
                        self.assertIn(flag, hc_part)
                    assert_pair(hc_part, "--parent", "hermes-a")
                    assert_pair(hc_part, "--name", expected_by_role[role_name]["name"])
                    assert_pair(
                        hc_part,
                        "--label",
                        f"personal.worker-name={by_role_meta[role_name]['display_name']}",
                    )
                    assert_pair(hc_part, "--cwd", dir_a)

                    self.assertEqual(cmd_part[0], hermes_exe)
                    self.assertIn("--cli", cmd_part)
                    assert_pair(cmd_part, "--in", dir_a)
                    assert_pair(cmd_part, "--model", by_role_meta[role_name]["model"])
                    assert_pair(cmd_part, "--provider", "custom")

            # Atlas launches via Python wrapper + explicit UUID + AGY model/effort, never --continue/--print.
            atlas_argv = self.mod.build_launch(
                "Atlas",
                "hermes-a",
                dir_a,
                hermes_exe,
                agy_exe,
                py_exe,
                wrapper_py,
                conversation=conv_uuid,
            )
            self.assertNotIn("--continue", atlas_argv)
            self.assertNotIn("--print", atlas_argv)
            sep = atlas_argv.index("--")
            atlas_hc = atlas_argv[:sep]
            atlas_cmd = atlas_argv[sep + 1 :]

            self.assertEqual(atlas_hc[:2], ["hc", "run"])
            for flag in ("--bg", "--keep", "--outlive-parent", "--no-notify"):
                self.assertIn(flag, atlas_hc)
            assert_pair(atlas_hc, "--parent", "hermes-a")
            assert_pair(atlas_hc, "--name", expected_by_role["Atlas"]["name"])
            assert_pair(atlas_hc, "--label", "personal.worker-name=Atlas - Heavy Tasks")
            assert_pair(atlas_hc, "--cwd", dir_a)

            self.assertEqual(atlas_cmd[:4], [py_exe, wrapper_py, agy_exe, conv_uuid])
            assert_pair(atlas_cmd, "--model", "gemini-4-hydrogen-high")
            assert_pair(atlas_cmd, "--effort", "high")

            # Reject missing or non-exact UUID for Atlas, relative paths, invalid role/parent.
            for bad_uuid in [
                None,
                "",
                "not-a-uuid",
                "550e8400e29b41d4a716446655440000",
                f"{{{conv_uuid}}}",
                f" {conv_uuid}",
                "--continue",
            ]:
                with self.subTest(bad_uuid=bad_uuid):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.build_launch(
                            "Atlas",
                            "hermes-a",
                            dir_a,
                            hermes_exe,
                            agy_exe,
                            py_exe,
                            wrapper_py,
                            conversation=bad_uuid,
                        )

            for bad_call in [
                ("UnknownRole", "hermes-a", dir_a, hermes_exe, agy_exe, py_exe, wrapper_py, None),
                ("Athena", "vps/hermes-a", dir_a, hermes_exe, agy_exe, py_exe, wrapper_py, None),
                ("Athena", "hermes-a", ".", hermes_exe, agy_exe, py_exe, wrapper_py, None),
                ("Athena", "hermes-a", dir_a, "hermes", agy_exe, py_exe, wrapper_py, None),
                ("Atlas", "hermes-a", dir_a, hermes_exe, "agy", py_exe, wrapper_py, conv_uuid),
                ("Atlas", "hermes-a", dir_a, hermes_exe, agy_exe, "python", wrapper_py, conv_uuid),
                ("Atlas", "hermes-a", dir_a, hermes_exe, agy_exe, py_exe, "scripts/agy-resume.py", conv_uuid),
            ]:
                with self.subTest(bad_call=bad_call):
                    with self.assertRaises((ValueError, TypeError)):
                        self.mod.build_launch(*bad_call)

    def test_verify_worker_accepts_canonical_identity_and_rejects_mismatches(self):
        with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
            dir_a = str(Path(tmp_a).resolve())
            dir_b = str(Path(tmp_b).resolve())

            plan_a = self.mod.roster_plan([], "hermes-a", dir_a)
            by_role_a = {item["role"]: item for item in plan_a["missing"]}
            plan_other_dir = self.mod.roster_plan([], "hermes-a", dir_b)
            by_role_b = {item["role"]: item for item in plan_other_dir["missing"]}

            valid_athena = {
                "address": "w-athena-1",
                "parent": "hermes-a",
                "state": "live",
                "name": by_role_a["Athena"]["name"],
                "labels": {"personal.worker-name": "Athena - Frontend"},
                "cwd": dir_a,
                "keep": True,
                "die_with_parent": False,
                "program": {"key": "hermes", "name": "Hermes", "agent": True},
            }
            verified_athena = self.mod.verify_worker("Athena", valid_athena, dir_a, "hermes-a")
            self.assertEqual(verified_athena["role"], "Athena")
            self.assertEqual(verified_athena["address"], "w-athena-1")

            valid_atlas = {
                "address": "w-atlas-1",
                "parent": "hermes-a",
                "state": "live",
                "name": by_role_a["Atlas"]["name"],
                "labels": {"personal.worker-name": "Atlas - Heavy Tasks"},
                "cwd": dir_a,
                "keep": True,
                "die_with_parent": False,
                "program": {"key": "agy", "name": "Antigravity", "agent": True},
            }
            verified_atlas = self.mod.verify_worker("Atlas", valid_atlas, dir_a, "hermes-a")
            self.assertEqual(verified_atlas["role"], "Atlas")
            self.assertEqual(verified_atlas["address"], "w-atlas-1")

            # Reject wrong engine, stale/mismatched parent or project, keep=False, die_with_parent=True, non-live.
            invalid_cases = [
                ("Athena", {**valid_athena, "program": {"key": "agy", "name": "Antigravity"}}),
                ("Athena", {**valid_athena, "program": {"key": "codex", "name": "Codex"}}),
                ("Atlas", {**valid_atlas, "program": {"key": "hermes", "name": "Hermes"}}),
                ("Atlas", {**valid_atlas, "program": {"key": "pwsh", "shell": True}}),
                ("Athena", {**valid_athena, "parent": "hermes-other"}),
                ("Athena", {**valid_athena, "parent": None}),
                ("Athena", {**valid_athena, "cwd": dir_b}),
                ("Athena", {**valid_athena, "cwd": "."}),
                ("Athena", {**valid_athena, "cwd": None}),
                ("Athena", {**valid_athena, "name": by_role_b["Athena"]["name"]}),
                ("Athena", {**valid_athena, "name": by_role_a["Hephaestus"]["name"]}),
                ("Athena", {**valid_athena, "labels": {"personal.worker-name": "Hephaestus - Backend"}}),
                ("Athena", {**valid_athena, "keep": False}),
                ("Athena", {k: v for k, v in valid_athena.items() if k != "keep"}),
                ("Athena", {**valid_athena, "die_with_parent": True}),
                ("Athena", {k: v for k, v in valid_athena.items() if k != "die_with_parent"}),
                ("Athena", {**valid_athena, "state": "finished"}),
            ]
            for role_name, bad_terminal in invalid_cases:
                with self.subTest(role=role_name, bad_terminal=bad_terminal):
                    with self.assertRaises(ValueError):
                        self.mod.verify_worker(role_name, bad_terminal, dir_a, "hermes-a")


if __name__ == "__main__":
    unittest.main()
