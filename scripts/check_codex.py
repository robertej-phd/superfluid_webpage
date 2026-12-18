"""List MCP tools with Codex in a temporary profile. Never starts a model turn."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import tempfile

from .check_mcp import require, target


async def inspect_tools(base, loopback, home):
    # Limit this registration to a disposable Codex home. No changes to the user's profile.
    config = f'[mcp_servers.hyperfluid]\nurl = "{loopback or base}/mcp"\n'
    if loopback:
        config += f'http_headers = {{ Host = "{base.split("//")[1]}" }}\n'
    (home / "config.toml").write_text(config, encoding="utf-8")
    env = {**os.environ, "CODEX_HOME": str(home)}
    if loopback:
        env["NO_PROXY"] = "localhost,127.0.0.1"
    proc = await asyncio.create_subprocess_exec(
        "codex", "app-server", "--listen", "stdio://", cwd=home, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=1024*1024,
    )

    async def rpc(request_id, method, params):
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            message["id"] = request_id
        proc.stdin.write((json.dumps(message) + "\n").encode())
        await proc.stdin.drain()
        if request_id is None:
            return
        while True:
            line = await proc.stdout.readline()
            require(line, "Codex app-server stopped")
            response = json.loads(line)
            if response.get("id") == request_id:
                require("error" not in response, str(response.get("error")))
                return response["result"]

    try:
        async with asyncio.timeout(45):
            await rpc(1, "initialize", {
                "clientInfo": {"name": "hyperfluid_probe", "title": "Hyperfluid", "version": "0.1.0"},
                "capabilities": {"experimentalApi": True},
            })
            await rpc(None, "initialized", {})
            status = await rpc(2, "mcpServerStatus/list", {"serverName": "hyperfluid"})
            names = sorted(next(s["tools"] for s in status["data"] if s["name"] == "hyperfluid"))
            require(names == ["estimate_print_cost", "get_printing_requirements"], "Codex tool list mismatch")
            print(json.dumps({"target": base, "configured_codex_tools": names}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=5)
            except TimeoutError:
                proc.kill()
                await proc.wait()


async def run(live):
    async with target(live) as (base, _, loopback):
        with tempfile.TemporaryDirectory() as home:
            await inspect_tools(base, loopback, Path(home))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    asyncio.run(run(parser.parse_args().live))
