"""纯 ASGI 的 Bearer 鉴权中间件。

为什么不直接用 FastMCP 的 token_verifier：那条路会强制一个假的 OAuth 授权服务器
（`issuer_url`），401 里还带一个指向不存在的 PRM 的 resource_metadata，TypeScript
客户端会顺着它去做发现。这里只做一件事——比对 Bearer，失败回 403。
"""
from __future__ import annotations

import hmac

from starlette.responses import JSONResponse

_UNAUTHORIZED = b'{"ok":false,"error":"unauthorized","hint":"Authorization: Bearer <token>"}'


class BearerAuth:
    """罩住整个 app（含 Mount 进来的 MCP），不改任何路由的签名。"""

    def __init__(self, app, token: str) -> None:
        self.app = app
        self.token = token
        self._expected = f"Bearer {token}".encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        if self._authorized(scope):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 4403})
            return
        response = JSONResponse(
            {"ok": False, "error": "unauthorized", "hint": "Authorization: Bearer <token>"},
            status_code=403,
        )
        await response(scope, receive, send)

    def _authorized(self, scope) -> bool:
        for name, value in scope.get("headers") or ():
            if name == b"authorization":
                return hmac.compare_digest(value, self._expected)
        return False
