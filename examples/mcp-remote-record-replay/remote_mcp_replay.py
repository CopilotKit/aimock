"""Record and deterministically replay a remote Streamable HTTP MCP server.

Demonstrates how to record tool definitions and read-only tool calls from any
remote Streamable HTTP MCP endpoint into an `aimock`-style JSON fixture, and
then replay that fixture offline using the official Python `mcp` SDK with:
- strict read-only tool allowlist enforcement before invoking any remote tool,
- terminal output sanitization for untrusted remote tool responses,
- deterministic assertion of tool lists and recorded tool call outputs, and
- strict mismatch rejection for unrecorded tool arguments (`MCP_FAKE_MISMATCH`).

Example against a public Streamable HTTP MCP server (such as battle.training):
    python3 examples/mcp-remote-record-replay/remote_mcp_replay.py record \
        --url https://api.battle.training/mcp \
        --tool get_ladder \
        --args '{"theater":"armor"}' \
        --out /tmp/battle-training-mcp.json

    python3 examples/mcp-remote-record-replay/remote_mcp_replay.py replay \
        --fixture /tmp/battle-training-mcp.json
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.server
import json
import os
import sys
import threading
from pathlib import Path
from typing import Any

from mcp import ClientSession

try:
    from mcp.shared.exceptions import MCPError as _McpError
except ImportError:  # pragma: no cover - compatibility with mcp 1.x
    from mcp.shared.exceptions import McpError as _McpError

try:
    from mcp.client.streamable_http import (
        streamable_http_client as _streamable_http_client,
    )
except ImportError:  # pragma: no cover - compatibility with mcp 1.x
    from mcp.client.streamable_http import (
        streamablehttp_client as _streamable_http_client,
    )

DEFAULT_UPSTREAM_URL = os.environ.get("AIMOCK_UPSTREAM_MCP_URL", "http://127.0.0.1:8787/mcp")
DEFAULT_READ_ONLY_ALLOWLIST: frozenset[str] = frozenset(
    {
        "get_ladder",
        "list_tournaments",
        "list_matches",
        "get_bot",
        "get_match",
        "get_rules",
        "list_theaters",
    }
)


def parse_json_args(raw: str) -> dict[str, Any]:
    """Parse CLI `--args` JSON and require a JSON object."""
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise TypeError("--args must decode to a JSON object")
    return parsed


def build_allowlist(raw_tools: str | None) -> frozenset[str]:
    """Build an explicit tool allowlist from comma-separated names or defaults."""
    if not raw_tools:
        return DEFAULT_READ_ONLY_ALLOWLIST
    names = {item.strip() for item in raw_tools.split(",") if item.strip()}
    if not names:
        raise ValueError("--allow-tools must contain at least one tool name")
    return frozenset(names)


def sanitize_terminal_text(text: str, *, max_chars: int = 1200) -> str:
    """Strip non-printable control characters from untrusted remote tool output."""
    cleaned = "".join(ch if (ch == "\n" or ch == "\t" or ord(ch) >= 32) else " " for ch in text)
    if len(cleaned) > max_chars:
        return cleaned[:max_chars] + "... [truncated]"
    return cleaned


def as_wire(model: Any) -> Any:
    """Serialize a Pydantic MCP model to its JSON wire representation."""
    if hasattr(model, "model_dump"):
        return model.model_dump(mode="json", by_alias=True, exclude_unset=True)
    return model


async def record_remote_mcp(
    *,
    url: str,
    tool_name: str,
    tool_args: dict[str, Any],
    allowlist: frozenset[str] = DEFAULT_READ_ONLY_ALLOWLIST,
) -> dict[str, Any]:
    """Connect to a remote Streamable HTTP MCP server and record a fixture."""
    if tool_name not in allowlist:
        raise PermissionError(
            f"Tool {tool_name!r} is not in the configured read-only allowlist: {sorted(allowlist)}"
        )

    async with _streamable_http_client(url) as streams:
        read_stream, write_stream = streams[0], streams[1]
        async with ClientSession(read_stream, write_stream) as session:
            init_result = as_wire(await session.initialize())
            listed = as_wire(await session.list_tools())
            tools_raw: list[dict[str, Any]] = listed.get("tools", [])
            tool_names = [str(t.get("name", "")) for t in tools_raw if isinstance(t, dict)]
            if tool_name not in tool_names:
                raise LookupError(f"Tool {tool_name!r} was not advertised by {url}")

            call_result = as_wire(await session.call_tool(tool_name, tool_args))

    recorded_tools: list[dict[str, Any]] = []
    for tool in tools_raw:
        entry: dict[str, Any] = {
            "name": tool["name"],
            "description": tool.get("description", ""),
            "inputSchema": tool.get("inputSchema", {"type": "object", "properties": {}}),
            "calls": [],
        }
        if tool["name"] == tool_name:
            entry["calls"].append({"args": tool_args, "result": call_result})
        recorded_tools.append(entry)

    return {
        "version": 1,
        "upstream": url,
        "serverInfo": init_result.get("serverInfo", {"name": "remote-mcp", "version": "1.0.0"}),
        "protocolVersion": init_result.get("protocolVersion", "2025-03-26"),
        "tools": recorded_tools,
    }


def _make_replay_handler(fixture: dict[str, Any]) -> type[http.server.BaseHTTPRequestHandler]:
    """Create a minimal Streamable HTTP JSON-RPC handler serving a recorded fixture."""
    tools_by_name = {t["name"]: t for t in fixture.get("tools", [])}
    server_info = fixture.get("serverInfo", {"name": "aimock-replay", "version": "1.0.0"})
    protocol_version = fixture.get("protocolVersion", "2025-03-26")

    class ReplayHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, payload: dict[str, Any] | None) -> None:
            body = json.dumps(payload).encode("utf-8") if payload is not None else b""
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Mcp-Session-Id", "aimock-offline-replay")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_DELETE(self) -> None:
            self._send_json(200, {"ok": True})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            req = json.loads(raw)
            req_id = req.get("id")
            method = req.get("method", "")
            params = req.get("params") or {}

            if req_id is None:
                self.send_response(202)
                self.send_header("Mcp-Session-Id", "aimock-offline-replay")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if method == "initialize":
                self._send_json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": protocol_version,
                            "capabilities": {"tools": {}},
                            "serverInfo": server_info,
                        },
                    },
                )
                return

            if method == "tools/list":
                wire_tools = [
                    {
                        "name": t["name"],
                        "description": t.get("description", ""),
                        "inputSchema": t.get("inputSchema", {"type": "object", "properties": {}}),
                    }
                    for t in fixture.get("tools", [])
                ]
                self._send_json(
                    200,
                    {"jsonrpc": "2.0", "id": req_id, "result": {"tools": wire_tools}},
                )
                return

            if method == "tools/call":
                name = str(params.get("name", ""))
                args = params.get("arguments") or {}
                tool = tools_by_name.get(name)
                if tool is not None:
                    for call in tool.get("calls", []):
                        if call.get("args", {}) == args:
                            self._send_json(
                                200,
                                {"jsonrpc": "2.0", "id": req_id, "result": call["result"]},
                            )
                            return
                self._send_json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": -32602,
                            "message": f"No recorded call for {name} with args {args}",
                            "data": {"aimock": {"code": "MCP_FAKE_MISMATCH"}},
                        },
                    },
                )
                return

            self._send_json(
                200,
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                },
            )

    return ReplayHandler


@contextlib.contextmanager
def offline_replay_server(fixture: dict[str, Any]):
    """Run an in-process offline Streamable HTTP MCP replay server on 127.0.0.1."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _make_replay_handler(fixture))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


async def verify_replay(url: str, fixture: dict[str, Any]) -> dict[str, Any]:
    """Replay all recorded calls against `url` and assert deterministic results."""
    expected_names = sorted(t["name"] for t in fixture.get("tools", []))
    matched_calls = 0
    total_calls = 0
    mismatch_code = ""

    async with _streamable_http_client(url) as streams:
        read_stream, write_stream = streams[0], streams[1]
        async with ClientSession(read_stream, write_stream) as session:
            await session.initialize()
            listed = as_wire(await session.list_tools())
            got_names = sorted(t["name"] for t in listed.get("tools", []))
            list_equal = got_names == expected_names

            first_tool: str | None = None
            for tool in fixture.get("tools", []):
                for call in tool.get("calls", []):
                    total_calls += 1
                    first_tool = first_tool or tool["name"]
                    got = as_wire(await session.call_tool(tool["name"], call.get("args", {})))
                    if got == call["result"]:
                        matched_calls += 1

            if first_tool is not None:
                try:
                    await session.call_tool(first_tool, {"__unrecorded__": True})
                except _McpError as exc:
                    data = exc.error.data if isinstance(exc.error.data, dict) else {}
                    mismatch_code = str(data.get("aimock", {}).get("code", "MCP_ERROR"))

    return {
        "list_equal": list_equal,
        "tool_count": len(expected_names),
        "matched_calls": matched_calls,
        "total_calls": total_calls,
        "mismatch_code": mismatch_code,
        "ok": list_equal and matched_calls == total_calls and bool(mismatch_code),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Record and replay a remote Streamable HTTP MCP server."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    rec = sub.add_parser("record", help="Record tool list and an allowlisted read-only tool call")
    rec.add_argument("--url", default=DEFAULT_UPSTREAM_URL, help="Remote Streamable HTTP MCP URL")
    rec.add_argument("--tool", required=True, help="Allowlisted read-only tool name to record")
    rec.add_argument("--args", default="{}", help="JSON object of arguments for --tool")
    rec.add_argument("--allow-tools", default=None, help="Comma-separated tool allowlist")
    rec.add_argument("--out", required=True, help="Output path for the recorded fixture JSON")

    rep = sub.add_parser("replay", help="Replay a recorded fixture offline or via --aimock-url")
    rep.add_argument("--fixture", required=True, help="Path to the recorded fixture JSON")
    rep.add_argument(
        "--aimock-url",
        default=None,
        help="Optional running aimock MCP URL (omit to use the built-in offline replay server)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "record":
            tool_args = parse_json_args(args.args)
            allowlist = build_allowlist(args.allow_tools)
            fixture = asyncio.run(
                record_remote_mcp(
                    url=args.url,
                    tool_name=args.tool,
                    tool_args=tool_args,
                    allowlist=allowlist,
                )
            )
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(fixture, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            preview = sanitize_terminal_text(json.dumps(fixture["tools"][0], ensure_ascii=False))
            summary = {
                "recorded": True,
                "upstream": fixture["upstream"],
                "tool_count": len(fixture["tools"]),
                "tool": args.tool,
                "fixture": str(out_path),
                "preview": preview,
            }
            print(json.dumps(summary, indent=2, ensure_ascii=False))
            return 0

        fixture = json.loads(Path(args.fixture).read_text(encoding="utf-8"))
        if args.aimock_url:
            result = asyncio.run(verify_replay(args.aimock_url, fixture))
        else:
            with offline_replay_server(fixture) as local_url:
                result = asyncio.run(verify_replay(local_url, fixture))
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0 if result["ok"] else 1
    except (OSError, ValueError, TypeError, PermissionError, LookupError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
