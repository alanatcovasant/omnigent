"""Kind ids eligible for the plain ticket filter column.

Labels outside the project's allowlist remain only in encrypted tags. Reading an
older label must never copy customer text into the plain column.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

DEFAULT_KINDS = ("feature", "bug", "chore", "design", "docs", "ops", "fix", "perf", "ux")
_KIND_ID = re.compile(r"[a-z][a-z0-9_-]{0,63}")


def is_kind_id(value: str) -> bool:
    """Whether a kind has the syntax required for a project-listed ID."""
    return _KIND_ID.fullmatch(value) is not None


def project_kind_names(config: Mapping[str, Any]) -> dict[str, str]:
    """Listed kind ids, in list order, each with its display name (the id when it has none).

    Reads ``{id, name}`` entries or legacy strings, with defaults when absent. A name is
    trimmed, and the first non-blank one for an id wins. Names aren't length-checked here;
    whatever writes the kind list should bound them, as stage names are.
    """
    settings = config.get("factory")
    values = settings.get("kinds", DEFAULT_KINDS) if isinstance(settings, dict) else DEFAULT_KINDS
    if not isinstance(values, (list, tuple)):
        return {}
    listed: dict[str, None] = {}
    names: dict[str, str] = {}
    for value in values:
        kind_id = value.get("id") if isinstance(value, Mapping) else value
        if not (isinstance(kind_id, str) and is_kind_id(kind_id)):
            continue
        listed.setdefault(kind_id)
        name = value.get("name") if isinstance(value, Mapping) else None
        if isinstance(name, str) and name.strip():
            names.setdefault(kind_id, name.strip())
    return {kind_id: names.get(kind_id, kind_id) for kind_id in listed}


def project_kinds(config: Mapping[str, Any]) -> frozenset[str]:
    """Ids from kind entries (or legacy strings), with defaults when absent."""
    return frozenset(project_kind_names(config))
