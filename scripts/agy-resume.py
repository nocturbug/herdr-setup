import base64
import hashlib
import os
import re
import subprocess
import sys
import time

UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
ALLOWED_OPTIONS = frozenset({"--model", "--effort", "--mode"})


def _validate_exe(exe):
    if not isinstance(exe, str):
        raise TypeError("exe must be a string")
    if not exe or not exe.strip() or "\x00" in exe or not os.path.isabs(exe):
        raise ValueError("exe must be a valid absolute path")


def _validate_uuid(conversation):
    if not isinstance(conversation, str):
        raise TypeError("conversation must be a string")
    if not UUID_RE.fullmatch(conversation):
        raise ValueError("conversation must be an exact hyphenated UUID")


def build_argv(exe, conversation, extra=()):
    """Build validated argv for resuming an explicit agy conversation UUID."""
    _validate_exe(exe)
    _validate_uuid(conversation)

    if extra is None:
        extra_items = []
    elif isinstance(extra, (str, bytes)):
        raise ValueError("extra must be a sequence of CLI arguments")
    else:
        extra_items = list(extra)

    validated_extra = []
    i = 0
    while i < len(extra_items):
        flag = extra_items[i]
        if not isinstance(flag, str):
            raise ValueError("extra arguments must be strings")
        if flag not in ALLOWED_OPTIONS:
            raise ValueError(f"unsupported or disallowed argument: {flag}")
        if i + 1 >= len(extra_items):
            raise ValueError(f"missing value for option: {flag}")
        value = extra_items[i + 1]
        if not isinstance(value, str) or not value.strip() or value.startswith("-") or "\x00" in value:
            raise ValueError(f"invalid value for option: {flag}")
        validated_extra.extend((flag, value))
        i += 2

    return [exe, "--conversation", conversation, *validated_extra]


def resume_sequence(argv, cwd, token, pid, now):
    """Build signed OSC 7577 cold-recovery frame with ST terminator."""
    if isinstance(argv, (str, bytes)) or not argv:
        raise ValueError("argv must be a non-empty sequence of strings")
    if not isinstance(token, str) or not token:
        raise ValueError("token must be a non-empty string")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        raise ValueError("pid must be a positive integer")
    if isinstance(now, bool) or not isinstance(now, int) or now < 0:
        raise ValueError("now must be a non-negative integer")

    encoded_args = []
    for arg in argv:
        if not isinstance(arg, str):
            raise ValueError("argv entries must be strings")
        encoded_args.append(base64.b64encode(arg.encode("utf-8")).decode("ascii"))

    fields = [f"pid={pid}", f"time={now}", f"argv={','.join(encoded_args)}"]
    if cwd is not None:
        if not isinstance(cwd, str):
            raise TypeError("cwd must be a string or None")
        if cwd:
            cwd_b64 = base64.b64encode(cwd.encode("utf-8")).decode("ascii")
            fields.append(f"cwd={cwd_b64}")

    body = ":".join(fields)
    mac = hashlib.sha256(f"{body}:{token}".encode("utf-8")).hexdigest()
    return f"\x1b]7577;{body}:mac={mac}\x1b\\"


def main(raw_argv=None):
    args = sys.argv[1:] if raw_argv is None else list(raw_argv)
    if len(args) < 2:
        sys.stderr.write("usage: agy-resume.py <absolute-exe> <uuid> [--model X --effort X --mode X]\n")
        return 2

    exe, conversation, *extra = args
    try:
        child_argv = build_argv(exe, conversation, extra)
        token = os.environ.get("OSC7577_TOKEN", "")
        if not token:
            raise ValueError("OSC7577_TOKEN environment variable is required")
        resume_argv = [sys.executable, os.path.abspath(__file__), exe, conversation, *extra]
        frame = resume_sequence(resume_argv, os.getcwd(), token, os.getpid(), int(time.time()))
    except (TypeError, ValueError) as exc:
        sys.stderr.write(f"agy-resume: {exc}\n")
        return 2

    if sys.stdout.isatty():
        sys.stdout.write(frame)
        sys.stdout.flush()

    return subprocess.call(child_argv)


if __name__ == "__main__":
    raise SystemExit(main())
