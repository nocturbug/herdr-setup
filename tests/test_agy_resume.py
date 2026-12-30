import base64
import hashlib
import importlib.util
import sys
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "agy-resume.py"
VALID_UUID = "550e8400-e29b-41d4-a716-446655440000"
VALID_EXE = sys.executable


def load_agy_resume():
    if not SCRIPT_PATH.is_file():
        raise FileNotFoundError(f"Expected wrapper script at {SCRIPT_PATH}")
    spec = importlib.util.spec_from_file_location("agy_resume", SCRIPT_PATH)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load module spec from {SCRIPT_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_osc_7577(frame, token):
    prefix = "\x1b]7577;"
    st = "\x1b\\"
    if not frame.startswith(prefix):
        raise AssertionError(f"Expected OSC 7577 prefix {prefix!r}, got {frame[:16]!r}")
    if not frame.endswith(st) or frame.endswith("\x07"):
        raise AssertionError(f"Expected ST terminator {st!r}, got {frame[-8:]!r}")
    payload = frame[len(prefix) : -len(st)]
    parts = payload.split(":")
    if len(parts) not in (4, 5):
        raise AssertionError(f"Expected 4 or 5 colon-separated key=value fields, got {len(parts)}: {parts!r}")
    body_parts = parts[:-1]
    mac_part = parts[-1]
    if not mac_part.startswith("mac="):
        raise AssertionError(f"Expected final field mac=..., got {mac_part!r}")
    mac_s = mac_part[len("mac=") :]
    body = ":".join(body_parts)
    expected_mac = hashlib.sha256(f"{body}:{token}".encode("utf-8")).hexdigest()
    if mac_s != expected_mac:
        raise AssertionError(f"MAC mismatch: expected {expected_mac}, got {mac_s}")

    kv = {}
    keys = []
    for part in body_parts:
        if "=" not in part:
            raise AssertionError(f"Expected key=value field, got {part!r}")
        k, v = part.split("=", 1)
        keys.append(k)
        kv[k] = v

    expected_keys = ["pid", "time", "argv", "cwd"] if "cwd" in kv else ["pid", "time", "argv"]
    if keys != expected_keys:
        raise AssertionError(f"Expected field order {expected_keys}, got {keys}")

    argv = [
        base64.b64decode(item.encode("ascii"), validate=True).decode("utf-8")
        for item in kv["argv"].split(",")
    ]
    cwd = (
        base64.b64decode(kv["cwd"].encode("ascii"), validate=True).decode("utf-8")
        if "cwd" in kv
        else None
    )
    return {
        "pid": int(kv["pid"]),
        "time": int(kv["time"]),
        "argv": argv,
        "cwd": cwd,
        "mac": mac_s,
    }


class TestAgyResume(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_agy_resume()

    def test_resume_sequence_official_protocol_vector(self):
        official_argv_b64 = "bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt"
        argv = [
            base64.b64decode(item.encode("ascii"), validate=True).decode("utf-8")
            for item in official_argv_b64.split(",")
        ]
        self.assertEqual(
            argv,
            ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
        )

        token = "dummy-token-replace-me"
        pid = 74877
        now = 1795543200
        expected_mac = "9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b"
        expected = (
            f"\x1b]7577;pid={pid}:time={now}:argv={official_argv_b64}:mac={expected_mac}\x1b\\"
        )

        actual = self.mod.resume_sequence(argv, None, token, pid, now)
        self.assertEqual(actual, expected)
        parsed = parse_osc_7577(actual, token)
        self.assertEqual(parsed["pid"], pid)
        self.assertEqual(parsed["time"], now)
        self.assertEqual(parsed["argv"], argv)
        self.assertIsNone(parsed["cwd"])
        self.assertEqual(parsed["mac"], expected_mac)

    def test_resume_sequence_round_trips_spaces_and_utf8_with_cwd(self):
        argv = [
            "C:\\Program Files\\Agy App\\agy.exe",
            "--conversation",
            VALID_UUID,
            "--model",
            "gemini 2.5 pro",
            "--mode",
            "accept-edits",
        ]
        cwd = "C:\\Users\\Alice Smith\\Projects\\café — layout"
        token = "tok-utf8-key"
        pid = 9876
        now = 1735430400

        frame = self.mod.resume_sequence(argv, cwd, token, pid, now)
        parsed = parse_osc_7577(frame, token)
        self.assertEqual(parsed["pid"], pid)
        self.assertEqual(parsed["time"], now)
        self.assertEqual(parsed["argv"], argv)
        self.assertEqual(parsed["cwd"], cwd)

    def test_build_argv_minimal_and_explicit_options(self):
        self.assertEqual(
            self.mod.build_argv(VALID_EXE, VALID_UUID, []),
            [VALID_EXE, "--conversation", VALID_UUID],
        )
        self.assertEqual(
            self.mod.build_argv(
                VALID_EXE,
                VALID_UUID,
                ["--model", "gemini-2.5-pro", "--effort", "high", "--mode", "accept-edits"],
            ),
            [
                VALID_EXE,
                "--conversation",
                VALID_UUID,
                "--model",
                "gemini-2.5-pro",
                "--effort",
                "high",
                "--mode",
                "accept-edits",
            ],
        )

    def test_build_argv_requires_absolute_exe(self):
        for bad_exe in [
            "",
            "   ",
            "agy",
            "agy.exe",
            "./agy",
            "scripts/agy.exe",
            None,
        ]:
            with self.subTest(bad_exe=bad_exe):
                with self.assertRaises((ValueError, TypeError)):
                    self.mod.build_argv(bad_exe, VALID_UUID, [])

    def test_build_argv_requires_exact_uuid(self):
        for bad_uuid in [
            "",
            "not-a-uuid",
            "550e8400e29b41d4a716446655440000",
            "{550e8400-e29b-41d4-a716-446655440000}",
            "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
            f" {VALID_UUID}",
            f"{VALID_UUID} ",
            "550e8400-e29b-41d4-a716-44665544000g",
            "--continue",
            None,
        ]:
            with self.subTest(bad_uuid=bad_uuid):
                with self.assertRaises((ValueError, TypeError)):
                    self.mod.build_argv(VALID_EXE, bad_uuid, [])

    def test_build_argv_rejects_session_overrides_unknown_flags_and_positionals(self):
        other_uuid = "660e8400-e29b-41d4-a716-446655440000"
        rejected_extras = [
            ["--continue"],
            ["--resume"],
            ["--resume", other_uuid],
            [f"--resume={other_uuid}"],
            ["--conversation", other_uuid],
            [f"--conversation={other_uuid}"],
            ["--model", "gemini-2.5-pro", "--continue"],
            ["--model", "gemini-2.5-pro", "--resume", other_uuid],
            ["--print"],
            ["--unknown", "value"],
            ["-p"],
            ["positional-arg"],
            ["--model", "gemini-2.5-pro", "extra-positional"],
            ["--"],
            ["--model"],
            ["--effort"],
            ["--mode"],
            ["--model", "--effort", "high"],
            ["--model", ""],
            ["--mode", "   "],
        ]
        for extra in rejected_extras:
            with self.subTest(extra=extra):
                with self.assertRaises(ValueError):
                    self.mod.build_argv(VALID_EXE, VALID_UUID, extra)


if __name__ == "__main__":
    unittest.main()
