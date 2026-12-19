"""Unit tests for examples/mcp-remote-record-replay/remote_mcp_replay.py."""

from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

SCRIPT_PATH = Path(__file__).resolve().parent / "remote_mcp_replay.py"
SPEC = importlib.util.spec_from_file_location("remote_mcp_replay", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


SAMPLE_FIXTURE: dict[str, Any] = {
    "version": 1,
    "upstream": "http://127.0.0.1:8787/mcp",
    "serverInfo": {"name": "demo-mcp", "version": "1.0.0"},
    "protocolVersion": "2025-03-26",
    "tools": [
        {
            "name": "get_ladder",
            "description": "Fetch the read-only leaderboard",
            "inputSchema": {
                "type": "object",
                "properties": {"theater": {"type": "string"}},
            },
            "calls": [
                {
                    "args": {"theater": "armor"},
                    "result": {
                        "content": [{"type": "text", "text": "rank 1: alpha"}],
                        "isError": False,
                    },
                }
            ],
        },
        {
            "name": "submit_bot",
            "description": "Write operation that should be blocked by allowlist",
            "inputSchema": {"type": "object", "properties": {}},
            "calls": [],
        },
    ],
}


def test_parse_json_args_accepts_object_and_rejects_non_object() -> None:
    assert MOD.parse_json_args('{"theater":"armor"}') == {"theater": "armor"}
    with pytest.raises(TypeError, match="JSON object"):
        MOD.parse_json_args("[1, 2, 3]")


def test_sanitize_terminal_text_strips_control_chars_and_truncates() -> None:
    dirty = "ok\x1b[31mred\x07" + ("a" * 30)
    cleaned = MOD.sanitize_terminal_text(dirty, max_chars=20)
    assert "\x1b" not in cleaned
    assert "\x07" not in cleaned
    assert cleaned.endswith("... [truncated]")


def test_record_blocks_non_allowlisted_write_tool() -> None:
    with pytest.raises(PermissionError, match="allowlist"):
        asyncio.run(
            MOD.record_remote_mcp(
                url="http://127.0.0.1:8787/mcp",
                tool_name="submit_bot",
                tool_args={},
            )
        )


def test_record_and_offline_replay_roundtrip(tmp_path: Path) -> None:
    # Serve SAMPLE_FIXTURE as a mock remote MCP upstream, record it, then replay offline.
    with MOD.offline_replay_server(SAMPLE_FIXTURE) as upstream_url:
        recorded = asyncio.run(
            MOD.record_remote_mcp(
                url=upstream_url,
                tool_name="get_ladder",
                tool_args={"theater": "armor"},
            )
        )

    fixture_path = tmp_path / "recorded.json"
    fixture_path.write_text(json.dumps(recorded, indent=2) + "\n", encoding="utf-8")

    loaded = json.loads(fixture_path.read_text(encoding="utf-8"))
    with MOD.offline_replay_server(loaded) as replay_url:
        report = asyncio.run(MOD.verify_replay(replay_url, loaded))

    assert report["ok"] is True
    assert report["list_equal"] is True
    assert report["tool_count"] == 2
    assert report["matched_calls"] == 1
    assert report["total_calls"] == 1
    assert report["mismatch_code"] == "MCP_FAKE_MISMATCH"
