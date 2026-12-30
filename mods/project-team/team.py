import hashlib
import os
import re
from pathlib import Path

ROLES = (
    {
        "role": "Athena",
        "display_name": "Athena - Frontend",
        "legacy_name": "herdr-pixel-frontend",
        "scope": "Athena - Frontend: Native UI, interaction, and accessibility.",
        "model": "kn/deepseek-v4-1-flash-1214",
        "effort": None,
        "cli": "hermes",
    },
    {
        "role": "Hephaestus",
        "display_name": "Hephaestus - Backend",
        "legacy_name": "herdr-forge-backend",
        "scope": "Hephaestus - Backend: Data contracts, state, and integrations.",
        "model": "cx/gpt-6.1-terra[1m]",
        "effort": None,
        "cli": "hermes",
    },
    {
        "role": "Themis",
        "display_name": "Themis - Code Review",
        "legacy_name": "herdr-lens-review",
        "scope": "Themis - Code Review: Read-only findings with file/line evidence and missing tests.",
        "model": "cx/gpt-6.1-terra[1m]",
        "effort": None,
        "cli": "hermes",
    },
    {
        "role": "Argus",
        "display_name": "Argus - Debug",
        "legacy_name": "herdr-trace-debug",
        "scope": "Argus - Debug: Reproduction, root cause, and a failing check; no edits unless assigned.",
        "model": "kn/deepseek-v4-1-flash-1214",
        "effort": None,
        "cli": "hermes",
    },
    {
        "role": "Atlas",
        "display_name": "Atlas - Heavy Tasks",
        "legacy_name": "agy-herdr-layout",
        "scope": "Atlas - Heavy Tasks (AGY): Cross-module refactors, migrations, or complex fixes after requirements are settled.",
        "model": "gemini-4-hydrogen-high",
        "effort": "high",
        "cli": "agy",
    },
)

_ROLE_BY_NAME = {entry["role"]: entry for entry in ROLES}
_ROLE_BY_LOWER = {entry["role"].lower(): entry["role"] for entry in ROLES}
_DISPLAY_TO_ROLE = {entry["display_name"].lower(): entry["role"] for entry in ROLES}
_LEGACY_TO_ROLE = {entry["legacy_name"].lower(): entry["role"] for entry in ROLES}
_GENERATED_ROLE_RE = re.compile(
    r"^(athena|hephaestus|themis|argus|atlas)-[0-9a-f]{6,}$"
)
_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def canonical_path(path):
    """Resolve and validate an existing absolute directory path."""
    if not isinstance(path, (str, os.PathLike)):
        raise TypeError("path must be a string or PathLike")
    raw = os.fspath(path)
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise ValueError("path must be a non-empty directory path")
    candidate = Path(raw)
    if not candidate.is_absolute():
        raise ValueError("path must be absolute")
    resolved = candidate.resolve(strict=True)
    if not resolved.is_dir():
        raise ValueError("path must be an existing directory")
    return str(resolved)


def _norm_key(path):
    return os.path.normcase(canonical_path(path))


def _try_norm_existing_dir(path):
    if not isinstance(path, (str, os.PathLike)):
        return None
    try:
        return _norm_key(path)
    except (TypeError, ValueError, OSError):
        return None


def board_for(boards, folder, bound=None):
    """Select or deterministically allocate a Kanban board slug for folder."""
    target_key = _norm_key(folder)
    if bound is not None and (not isinstance(bound, str) or not bound.strip() or bound == "default"):
        raise ValueError("bound board slug is invalid")

    occupied_slugs = set()
    matches = []
    for board in boards or ():
        if not isinstance(board, dict):
            continue
        slug = board.get("slug")
        if isinstance(slug, str) and slug:
            occupied_slugs.add(slug)
        if board.get("archived") or board.get("status") == "archived":
            continue
        if not isinstance(slug, str) or not slug or slug == "default":
            continue
        if board.get("default") or board.get("is_default"):
            continue
        workdir_key = _try_norm_existing_dir(board.get("default_workdir"))
        if workdir_key is not None and workdir_key == target_key:
            matches.append(slug)

    if len(matches) > 1:
        raise ValueError("ambiguous boards for folder")

    if bound is not None:
        if len(matches) != 1 or matches[0] != bound:
            raise ValueError("bound board does not match folder")
        return bound

    if len(matches) == 1:
        return matches[0]

    digest = hashlib.sha256(target_key.encode("utf-8")).hexdigest()[:8]
    base = f"project-{digest}"
    slug = base
    suffix = 2
    while slug in occupied_slugs:
        slug = f"{base}-{suffix}"
        suffix += 1
    return slug


def _match_role_text(text):
    if not isinstance(text, str):
        return None
    cleaned = text.strip().lower()
    if not cleaned:
        return None
    if cleaned in _ROLE_BY_LOWER:
        return _ROLE_BY_LOWER[cleaned]
    if cleaned in _DISPLAY_TO_ROLE:
        return _DISPLAY_TO_ROLE[cleaned]
    if cleaned in _LEGACY_TO_ROLE:
        return _LEGACY_TO_ROLE[cleaned]
    match = _GENERATED_ROLE_RE.match(cleaned)
    if not match:
        return None
    return _ROLE_BY_LOWER[match.group(1)]


def _detect_role(child):
    labels = child.get("labels")
    label_val = labels.get("personal.worker-name") if isinstance(labels, dict) else None
    from_label = _match_role_text(label_val)
    from_name = _match_role_text(child.get("name"))
    if from_label and from_name and from_label != from_name:
        raise ValueError("conflicting role name and label on worker")
    return from_label or from_name


def _child_workspace(child):
    foreground = child.get("foreground")
    fg_cwd = foreground.get("cwd") if isinstance(foreground, dict) else None
    for candidate in (child.get("cwd"), fg_cwd, child.get("workspace"), child.get("workspace_path")):
        if isinstance(candidate, (str, os.PathLike)) and str(candidate).strip():
            return candidate
    return None


def _worker_name(role, parent, target_key):
    scope_hash = hashlib.sha256(f"{parent}\0{target_key}".encode("utf-8")).hexdigest()[:6]
    return f"{role.lower()}-{scope_hash}"


def roster_plan(children, parent, folder):
    """Plan missing and reusable project team workers scoped by parent and folder."""
    if not isinstance(parent, str) or not parent.strip():
        raise ValueError("parent must be a non-empty terminal address")
    target = canonical_path(folder)
    target_key = os.path.normcase(target)

    existing = {}
    for child in children or ():
        if not isinstance(child, dict):
            continue
        if "state" in child and child["state"] != "live":
            continue
        if child.get("parent") != parent:
            continue

        role = _detect_role(child)
        if role is None:
            continue

        ws = _child_workspace(child)
        ws_key = _try_norm_existing_dir(ws)
        if ws_key is None or ws_key != target_key:
            raise ValueError(f"role {role} under parent {parent} has unverified or mismatched workspace")
        if role in existing:
            raise ValueError(f"duplicate role {role} under parent {parent}")
        existing[role] = child

    missing = []
    for entry in ROLES:
        if entry["role"] in existing:
            continue
        missing.append(
            {
                "role": entry["role"],
                "name": _worker_name(entry["role"], parent, target_key),
                "display_name": entry["display_name"],
                "scope": entry["scope"],
                "model": entry["model"],
                "effort": entry["effort"],
                "cli": entry["cli"],
            }
        )

    return {
        "parent": parent,
        "folder": target,
        "existing": existing,
        "missing": missing,
    }


def _validate_local_id(value, label):
    if not isinstance(value, str):
        raise TypeError(f"{label} must be a string")
    if (
        not value
        or value != value.strip()
        or "/" in value
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise ValueError(f"{label} must be a valid local identifier")


def plan_scope(space_id, parent, folder, boards, children, bound=None, bindings=None):
    """Resolve board and team roster for a single local space, parent, and folder."""
    _validate_local_id(space_id, "space_id")
    _validate_local_id(parent, "parent")

    if bindings is None:
        bindings_map = {}
    elif not isinstance(bindings, dict):
        raise TypeError("bindings must be a dict or None")
    else:
        bindings_map = bindings

    existing_bound = bindings_map.get(space_id)
    if existing_bound is not None:
        if not isinstance(existing_bound, str) or not existing_bound.strip() or existing_bound == "default":
            raise ValueError("existing space binding is invalid")
        if bound is not None and bound != existing_bound:
            raise ValueError("bound does not match existing space binding")

    effective_bound = bound if bound is not None else existing_bound
    board = board_for(boards, folder, bound=effective_bound)

    for other_space, other_slug in bindings_map.items():
        if other_space != space_id and other_slug == board:
            raise ValueError(f"board {board} is already bound to {other_space}")

    roster = roster_plan(children, parent, folder)
    return {
        "space_id": space_id,
        "parent": parent,
        "folder": roster["folder"],
        "board": board,
        "roster": roster,
    }


def _require_role(role):
    if not isinstance(role, str) or role not in _ROLE_BY_NAME:
        raise ValueError(f"unknown role: {role!r}")
    return _ROLE_BY_NAME[role]


def _require_abs_path(path, label):
    if not isinstance(path, str):
        raise TypeError(f"{label} must be a string")
    if not path.strip() or "\x00" in path or not os.path.isabs(path):
        raise ValueError(f"{label} must be an absolute path")


def _require_uuid(conversation):
    if not isinstance(conversation, str):
        raise TypeError("conversation must be a string")
    if not _UUID_RE.fullmatch(conversation):
        raise ValueError("conversation must be an exact hyphenated UUID")


def build_launch(role, parent, folder, hermes, agy, python, wrapper, conversation=None):
    """Build explicit hc run argv for launching a project team worker."""
    entry = _require_role(role)
    _validate_local_id(parent, "parent")
    target = canonical_path(folder)
    target_key = os.path.normcase(target)
    name = _worker_name(entry["role"], parent, target_key)

    hc_prefix = [
        "hc",
        "run",
        "--bg",
        "--keep",
        "--outlive-parent",
        "--no-notify",
        "--parent",
        parent,
        "--name",
        name,
        "--label",
        f"personal.worker-name={entry['display_name']}",
        "--cwd",
        target,
        "--",
    ]
    if entry["cli"] == "agy":
        _require_abs_path(python, "python")
        _require_abs_path(wrapper, "wrapper")
        _require_abs_path(agy, "agy")
        _require_uuid(conversation)
        return hc_prefix + [
            python,
            wrapper,
            agy,
            conversation,
            "--model",
            entry["model"],
            "--effort",
            entry["effort"],
            "--mode",
            "accept-edits",
        ]

    _require_abs_path(hermes, "hermes")
    return hc_prefix + [
        hermes,
        "--cli",
        "--in",
        target,
        "--provider",
        "custom",
        "--model",
        entry["model"],
    ]


def _canonical_engine(terminal):
    status_obj = terminal.get("status")
    if isinstance(status_obj, dict):
        app = status_obj.get("app")
        if isinstance(app, str) and app.strip():
            return app.strip().lower()
    program = terminal.get("program")
    if isinstance(program, dict):
        key = program.get("key")
        if isinstance(key, str) and key.strip():
            return key.strip().lower()
    return None


def verify_worker(role, terminal, folder, parent):
    """Verify a live terminal matches the expected role, engine, parent, lifecycle, and workspace."""
    entry = _require_role(role)
    _validate_local_id(parent, "parent")
    target = canonical_path(folder)
    target_key = os.path.normcase(target)

    if not isinstance(terminal, dict):
        raise ValueError("terminal must be a dict")
    if terminal.get("state") != "live":
        raise ValueError("terminal is not live")
    if terminal.get("parent") != parent:
        raise ValueError("terminal parent mismatch")
    if terminal.get("keep") is not True:
        raise ValueError("terminal keep must be true")
    if terminal.get("die_with_parent") is not False:
        raise ValueError("terminal die_with_parent must be false")

    ws_key = _try_norm_existing_dir(_child_workspace(terminal))
    if ws_key is None or ws_key != target_key:
        raise ValueError("terminal workspace mismatch")

    expected_name = _worker_name(entry["role"], parent, target_key)
    if terminal.get("name") != expected_name:
        raise ValueError("terminal canonical name mismatch")

    labels = terminal.get("labels")
    label_val = labels.get("personal.worker-name") if isinstance(labels, dict) else None
    if label_val != entry["display_name"]:
        raise ValueError("terminal label mismatch")

    engine = _canonical_engine(terminal)
    expected_engines = ("agy", "antigravity") if entry["cli"] == "agy" else ("hermes",)
    if engine not in expected_engines:
        raise ValueError(f"terminal engine mismatch: {engine!r}")

    return {
        "role": entry["role"],
        "address": terminal.get("address"),
        "name": expected_name,
        "folder": target,
    }
