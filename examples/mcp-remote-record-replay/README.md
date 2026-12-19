# Remote Streamable HTTP MCP Record & Replay (Python)

This example shows how to record tool definitions and read-only tool calls from a remote Streamable
HTTP MCP server into an `aimock`-compatible JSON fixture, and then replay them deterministically
offline with the official Python `mcp` SDK.

## Why This Pattern

When testing agents against external Streamable HTTP MCP servers, live network calls are slow,
flaky, and hard to assert in CI. Recording a fixture once (either via `aimock`'s
`--mcp-record /mcp=<upstream>` proxy or directly with `remote_mcp_replay.py record`) lets your
Python test suite replay exact tool schemas and responses offline while rejecting unrecorded calls
with `MCP_FAKE_MISMATCH`.

## Prerequisites

```bash
pip install -r examples/mcp-remote-record-replay/requirements.txt
```

## Quick Start (Local Loopback Default)

By default, `record` targets `http://127.0.0.1:8787/mcp` (configurable via
`AIMOCK_UPSTREAM_MCP_URL` or `--url`):

```bash
python3 examples/mcp-remote-record-replay/remote_mcp_replay.py record \
  --tool get_ladder \
  --args '{"theater":"armor"}' \
  --out /tmp/local-mcp-fixture.json

python3 examples/mcp-remote-record-replay/remote_mcp_replay.py replay \
  --fixture /tmp/local-mcp-fixture.json
```

## Recording a Public Streamable HTTP MCP Server

You can point `--url` at any public Streamable HTTP MCP endpoint. For example, to record and replay
the read-only leaderboard from [battle.training](https://battle.training)
(`https://api.battle.training/mcp`, no API key required for read-only tools):

```bash
# 1. Record tools + an allowlisted read-only call
python3 examples/mcp-remote-record-replay/remote_mcp_replay.py record \
  --url https://api.battle.training/mcp \
  --tool get_ladder \
  --args '{"theater":"armor"}' \
  --out /tmp/battle-training-mcp.json

# 2. Replay offline (zero network calls) and assert deterministic output
python3 examples/mcp-remote-record-replay/remote_mcp_replay.py replay \
  --fixture /tmp/battle-training-mcp.json
```

You can also pass `--aimock-url http://127.0.0.1:4010/mcp?testId=remote` to verify the recorded
fixture against a running `aimock` server.

## Running the Unit Tests

```bash
pytest -q examples/mcp-remote-record-replay/test_remote_mcp_replay.py
```

## Security Note

Treat tool descriptions, schemas, and responses from any third-party remote MCP server as untrusted
external input. Keep `--allow-tools` restricted to read-only tools (default: `get_ladder`,
`list_tournaments`, `list_matches`, `get_bot`, `get_match`, `get_rules`, `list_theaters`), avoid
sending local credentials or secrets to external endpoints, and note that control characters are
stripped before printing previews to the terminal.
