"""同端口装配：`/api` 与 `/mcp` 共存、鉴权罩住两边、lifespan 漏跑必须 500。"""
from __future__ import annotations

import asyncio
import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from storydb.serve.app import create_app

TOKEN = "test-token"


class _Server:
    """在后台线程里跑一个真 uvicorn，好让 lifespan / Mount 的行为与生产一致。"""

    def __init__(self, app) -> None:
        import uvicorn

        config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="critical", access_log=False, lifespan="on")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def __enter__(self) -> "_Server":
        self.thread.start()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not self.server.started:
            time.sleep(0.02)
        if not self.server.started:
            raise RuntimeError("uvicorn 没起来")
        socket = self.server.servers[0].sockets[0]
        self.port = int(socket.getsockname()[1])
        return self

    def __exit__(self, *exc) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=10)

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def get(self, path: str, token: str | None = TOKEN) -> tuple[int, dict | str]:
        request = urllib.request.Request(self.base + path)
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                body = response.read().decode("utf-8")
                try:
                    return response.status, json.loads(body)
                except ValueError:
                    return response.status, body
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode("utf-8", "replace")

    def post(self, path: str, payload: dict, token: str | None = TOKEN, *, accept: str = "application/json, text/event-stream") -> tuple[int, str]:
        request = urllib.request.Request(
            self.base + path,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json", "Accept": accept},
        )
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode("utf-8", "replace")


class ServeAppTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state_dir = Path(self._tmp.name)

    def _app(self, **kwargs):
        return create_app(token=TOKEN, state_dir=self.state_dir, **kwargs)

    # ---------------------------------------------------------------- /api
    def test_health_is_authenticated_and_complete(self) -> None:
        with _Server(self._app()) as server:
            status, payload = server.get("/api/health", token=None)
            self.assertEqual(status, 403, "无 token 必须 403（不是 401，避免触发 OAuth 发现）")
            self.assertIn("unauthorized", str(payload))

            status, payload = server.get("/api/health", token="wrong")
            self.assertEqual(status, 403)

            status, payload = server.get("/api/health")
            self.assertEqual(status, 200)
            assert isinstance(payload, dict)
            for key in ("ok", "storydb", "schema", "python", "ffmpeg", "ffprobe", "features"):
                self.assertIn(key, payload)
            self.assertIs(payload["ok"], True)
            self.assertIn("jobModelConfig", payload["features"])

    def test_api_routes_are_not_swallowed_by_the_mount(self) -> None:
        with _Server(self._app()) as server:
            status, payload = server.get("/api/health")
            self.assertEqual(status, 200)
            self.assertIsInstance(payload, dict)
            self.assertEqual(payload["stateDir"], str(self.state_dir))

    def test_shutdown_endpoint_invokes_callback(self) -> None:
        calls: list[int] = []
        with _Server(self._app(on_shutdown=lambda: calls.append(1))) as server:
            status, body = server.post("/api/shutdown", {})
            self.assertEqual(status, 202)
            self.assertIn("stopping", body)
            self.assertEqual(calls, [1])

    # ---------------------------------------------------------------- /mcp
    def test_mcp_requires_token_and_lists_tools(self) -> None:
        from mcp import ClientSession
        from mcp.client.streamable_http import streamablehttp_client

        with _Server(self._app()) as server:
            status, _ = server.post("/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}, token=None)
            self.assertEqual(status, 403, "/mcp 也必须要求 token")

            async def list_tools() -> list[str]:
                async with streamablehttp_client(
                    f"{server.base}/mcp", headers={"Authorization": f"Bearer {TOKEN}"}
                ) as (read, write, _):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        result = await session.list_tools()
                        return [tool.name for tool in result.tools]

            names = asyncio.run(list_tools())
            self.assertIn("arrange", names)
            self.assertGreaterEqual(len(names), 9)

    def test_missing_session_manager_run_is_a_500(self) -> None:
        """反向回归：谁"简化"掉父 lifespan 里的 session_manager.run()，这条会红。"""
        with _Server(self._app(skip_session_manager=True)) as server:
            status, body = server.post(
                "/mcp",
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {"name": "probe", "version": "0"},
                    },
                },
            )
            self.assertEqual(status, 500, body[:200])


if __name__ == "__main__":
    unittest.main()
