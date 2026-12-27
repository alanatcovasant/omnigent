"""Live e2e: cursor-native cost / token-usage tracking (docs/cursor-native-cost-tracking.md §7).

Drives the real ``cursor-agent`` interactive TUI under ``omnigent cursor`` against
a live test server and checks the whole usage path end to end:

* **positive, priced model** (``gpt-5.4``) — two turns. The workspace
  ``.cursor/hooks.json`` ``stop`` hook fires once per turn and appends to
  ``<bridge_dir>/cursor_usage.jsonl``; the runner poller POSTs cumulative
  ``external_session_usage``; ``GET /v1/sessions/{id}`` reports per-model
  input/output/cache-read tokens **and** a non-null cost.
* **positive, unpriced model** (``composer-2.5``, Cursor's own model, not in the
  pricing catalog) — tokens still reach the server, cost stays ``None`` ("—" in
  the web UI).
* **trust gate** — both positive runs launch **without** ``-f`` (Cursor's
  force/trust flag) in a fresh, never-trusted temp workspace. Project hooks load
  only in a trusted workspace, so the hook firing proves the cursor-native trust
  handling lets them load.
* **negative** — a headless ``cursor-agent -p`` run in a workspace carrying the
  same Omnigent ``hooks.json`` records **no** usage (hooks fire only in the
  interactive loop).

Opt-in only (needs a logged-in Cursor CLI and tmux)::

    OMNIGENT_E2E_CURSOR_NATIVE=1 \\
    OMNIGENT_CURSOR_PATH=/path/to/real/cursor-agent \\
    .venv/bin/python -m pytest tests/e2e/test_cursor_native_usage_live_e2e.py \\
        --llm-api-key dummy -v -s

``--llm-api-key`` only satisfies the test server's startup; the turns
authenticate through the ambient ``cursor-agent login``. ``--profile`` is
optional here. Each case prints PASS/FAIL; pytest exits non-zero on any failure.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path

import httpx
import pytest

from omnigent.harnesses.cursor_native.bridge import (
    bridge_dir_for_session_id,
    kill_session,
    write_hooks_config,
)
from omnigent.harnesses.cursor_native.usage import USAGE_FILE
from tests.e2e._native_resume_helpers import (
    cli_env,
    inject_user_message,
    omnigent_console_script,
    poll_for_assistant_marker,
    spawn_cli_background,
    wait_for_conversation_id,
    wait_for_terminal_ready,
)


def _cursor_executable() -> str | None:
    """Resolve cursor-agent the way the harness does (env override, then PATH)."""
    return os.environ.get("OMNIGENT_CURSOR_PATH") or shutil.which("cursor-agent")


pytestmark = pytest.mark.skipif(
    os.environ.get("OMNIGENT_E2E_CURSOR_NATIVE") != "1"
    or _cursor_executable() is None
    or shutil.which("tmux") is None,
    reason=(
        "cursor-native usage e2e needs a logged-in cursor-agent and tmux; set "
        "OMNIGENT_E2E_CURSOR_NATIVE=1 to run"
    ),
)

PRICED_MODEL = os.environ.get("OMNIGENT_E2E_CURSOR_PRICED_MODEL", "gpt-5.4")
UNPRICED_MODEL = os.environ.get("OMNIGENT_E2E_CURSOR_UNPRICED_MODEL", "composer-2.5")

_CONV_ID_TIMEOUT = 120.0
_TERMINAL_READY_TIMEOUT = 90.0
_REPLY_TIMEOUT = 180.0
_USAGE_TIMEOUT = 60.0


def _with_cursor_on_path(env: dict[str, str], tmp_path: Path) -> dict[str, str]:
    """Put ``OMNIGENT_CURSOR_PATH`` first on PATH as ``cursor-agent``.

    The host's harness-readiness gate (``harness_is_configured``) probes
    ``cursor-agent`` on PATH and ignores ``OMNIGENT_CURSOR_PATH``. When PATH's
    ``cursor-agent`` is something else (e.g. another vendor's shim), the launch is
    refused with "harness 'cursor-native' is not configured". Shimming PATH keeps
    the readiness probe and the launch on the same binary.
    """
    override = os.environ.get("OMNIGENT_CURSOR_PATH")
    if not override:
        return env
    shim_dir = tmp_path / "cursor-bin"
    shim_dir.mkdir(exist_ok=True)
    link = shim_dir / "cursor-agent"
    if not link.exists():
        link.symlink_to(override)
    env = dict(env)
    env["PATH"] = f"{shim_dir}{os.pathsep}{env.get('PATH', '')}"
    return env


def _report(name: str, ok: bool, detail: str) -> None:
    print(f"\n{'PASS' if ok else 'FAIL'}: {name} — {detail}", flush=True)


def _read_usage_lines(bridge_dir: Path) -> list[dict[str, object]]:
    path = bridge_dir / USAGE_FILE
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def _poll_usage_lines(bridge_dir: Path, *, count: int, timeout: float) -> list[dict[str, object]]:
    deadline = time.monotonic() + timeout
    lines = _read_usage_lines(bridge_dir)
    while time.monotonic() < deadline and len(lines) < count:
        time.sleep(1.0)
        lines = _read_usage_lines(bridge_dir)
    return lines


def _poll_session_usage(
    client: httpx.Client, conversation_id: str, *, min_output: int, timeout: float
) -> dict[str, object]:
    """Poll the session until its usage_by_model shows >= *min_output* output tokens."""
    deadline = time.monotonic() + timeout
    body: dict[str, object] = {}
    while time.monotonic() < deadline:
        resp = client.get(f"/v1/sessions/{conversation_id}", params={"include_usage": "true"})
        if resp.status_code == 200:
            body = resp.json()
            by_model = body.get("usage_by_model") or {}
            total_out = sum((m or {}).get("output_tokens") or 0 for m in by_model.values())
            if total_out >= min_output:
                return body
        time.sleep(1.0)
    return body


def _run_turns(
    server: str,
    tmp_path: Path,
    request: pytest.FixtureRequest,
    *,
    model: str,
    turns: int,
) -> tuple[str, Path, list[dict[str, object]], dict[str, object], Path]:
    """Launch ``omnigent cursor --model <model>`` (no ``-f``) and drive *turns* turns."""
    profile = request.config.getoption("--profile") or None
    pwd_dir = tmp_path / f"pwd-{model}"
    pwd_dir.mkdir()
    env = _with_cursor_on_path(cli_env(profile=profile), tmp_path)
    omni = str(omnigent_console_script())
    handle = spawn_cli_background(
        [omni, "cursor", "--server", server, "--model", model],
        env=env,
        cwd=str(pwd_dir),
    )
    conversation_id = ""
    try:
        conversation_id = wait_for_conversation_id(handle, timeout=_CONV_ID_TIMEOUT)
        bridge_dir = bridge_dir_for_session_id(conversation_id)
        with httpx.Client(base_url=server, timeout=30) as client:
            wait_for_terminal_ready(
                client,
                conversation_id=conversation_id,
                harness="cursor",
                timeout=_TERMINAL_READY_TIMEOUT,
            )
            for turn in range(1, turns + 1):
                marker = f"USAGE{turn}_{uuid.uuid4().hex[:6].upper()}"
                inject_user_message(
                    client,
                    conversation_id=conversation_id,
                    text=f"Reply with ONLY this exact word and nothing else: {marker}",
                )
                try:
                    poll_for_assistant_marker(
                        client,
                        conversation_id=conversation_id,
                        marker=marker,
                        timeout=_REPLY_TIMEOUT,
                    )
                except AssertionError as exc:
                    raise AssertionError(
                        f"turn {turn} marker {marker!r} never came back (trust gate or "
                        f"TUI hang?)\nCLI tail:\n{handle.output()[-3000:]}"
                    ) from exc
            lines = _poll_usage_lines(bridge_dir, count=turns, timeout=_USAGE_TIMEOUT)
            min_output = sum(int(line.get("output_tokens") or 0) for line in lines) or 1
            session = _poll_session_usage(
                client, conversation_id, min_output=min_output, timeout=_USAGE_TIMEOUT
            )
        return conversation_id, bridge_dir, lines, session, pwd_dir
    finally:
        handle.terminate()
        if conversation_id:
            kill_session(bridge_dir_for_session_id(conversation_id))


def _assert_usage(
    name: str,
    *,
    turns: int,
    lines: list[dict[str, object]],
    session: dict[str, object],
    pwd_dir: Path,
    expect_cost: bool,
) -> None:
    print(f"\n[{name}] cursor_usage.jsonl:\n" + "\n".join(json.dumps(x) for x in lines))
    print(
        f"[{name}] session usage_by_model={json.dumps(session.get('usage_by_model'))} "
        f"total_cost_usd={session.get('total_cost_usd')!r}"
    )
    hooks = json.loads((pwd_dir / ".cursor" / "hooks.json").read_text())
    stop_cmds = [h.get("command", "") for h in hooks.get("hooks", {}).get("stop", [])]
    ok = any("record-usage" in c for c in stop_cmds)
    _report(f"{name}: hooks.json registers stop hook", ok, f"stop={stop_cmds}")
    assert ok

    gen_ids = {x.get("generation_id") for x in lines}
    ok = len(lines) >= turns and len(gen_ids) >= turns
    _report(
        f"{name}: stop hook wrote one usage line per turn (trust gate let project hooks load)",
        ok,
        f"{len(lines)} lines / {len(gen_ids)} generation ids for {turns} turns",
    )
    assert ok

    by_model = session.get("usage_by_model") or {}
    tot_in = sum((m or {}).get("input_tokens") or 0 for m in by_model.values())
    tot_out = sum((m or {}).get("output_tokens") or 0 for m in by_model.values())
    tot_cache = sum((m or {}).get("cache_read_input_tokens") or 0 for m in by_model.values())
    exp_out = sum(int(x.get("output_tokens") or 0) for x in lines)
    exp_cache = sum(int(x.get("cache_read_tokens") or 0) for x in lines)
    exp_in = sum(int(x.get("input_tokens") or 0) for x in lines) - exp_cache
    ok = tot_out == exp_out and tot_cache == exp_cache and tot_in == exp_in and tot_out > 0
    _report(
        f"{name}: cumulative tokens reached the server",
        ok,
        f"server in={tot_in} out={tot_out} cache_read={tot_cache}; "
        f"expected in={exp_in} out={exp_out} cache_read={exp_cache}",
    )
    assert ok

    cost = session.get("total_cost_usd")
    ok = (cost is not None and float(cost) > 0) if expect_cost else cost is None
    _report(
        f"{name}: cost {'priced' if expect_cost else 'unpriced (—)'}",
        ok,
        f"total_cost_usd={cost!r}",
    )
    assert ok


def test_cursor_native_usage_priced_model_two_turns(
    resume_test_server: str, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    """Two TUI turns on a catalog-priced model → tokens and cost reach the server."""
    _, _, lines, session, pwd_dir = _run_turns(
        resume_test_server, tmp_path, request, model=PRICED_MODEL, turns=2
    )
    _assert_usage(
        f"priced[{PRICED_MODEL}]",
        turns=2,
        lines=lines,
        session=session,
        pwd_dir=pwd_dir,
        expect_cost=True,
    )


def test_cursor_native_usage_unpriced_model_shows_no_cost(
    resume_test_server: str, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    """A model missing from the pricing catalog → tokens tracked, cost stays None."""
    _, _, lines, session, pwd_dir = _run_turns(
        resume_test_server, tmp_path, request, model=UNPRICED_MODEL, turns=2
    )
    _assert_usage(
        f"unpriced[{UNPRICED_MODEL}]",
        turns=2,
        lines=lines,
        session=session,
        pwd_dir=pwd_dir,
        expect_cost=False,
    )


def test_cursor_native_headless_print_records_no_usage(tmp_path: Path) -> None:
    """Negative: ``cursor-agent -p`` (headless) never fires the stop hook."""
    workspace = tmp_path / "headless"
    workspace.mkdir()
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    write_hooks_config(workspace, bridge_dir)
    marker = f"HEADLESS_{uuid.uuid4().hex[:6].upper()}"
    exe = _cursor_executable()
    assert exe is not None
    proc = subprocess.run(
        [
            exe,
            "-p",
            "-f",
            "--output-format",
            "text",
            "--model",
            UNPRICED_MODEL,
            f"Reply with ONLY this exact word and nothing else: {marker}",
        ],
        cwd=workspace,
        capture_output=True,
        text=True,
        timeout=240,
        check=False,
    )
    print(f"\n[headless] exit={proc.returncode} stdout={proc.stdout.strip()[-300:]!r}")
    ok = proc.returncode == 0 and marker in proc.stdout
    _report("headless: -p turn completed", ok, f"exit={proc.returncode}")
    assert ok, proc.stderr[-2000:]
    time.sleep(3.0)
    lines = _read_usage_lines(bridge_dir)
    ok = not lines
    _report("headless: -p run recorded no usage", ok, f"{len(lines)} usage lines")
    assert ok
