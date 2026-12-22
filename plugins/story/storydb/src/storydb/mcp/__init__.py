"""可选 MCP 适配层；核心库不依赖 mcp。"""
from .server import create_server

__all__ = ["create_server"]
