"""MCP 适配层：只验证工具注册，不启动服务、不跑流水线。"""
from __future__ import annotations

import asyncio
import importlib.util
import unittest

MCP_INSTALLED = importlib.util.find_spec("mcp") is not None


@unittest.skipUnless(MCP_INSTALLED, "需要可选依赖 mcp；pip install -e '.[mcp]'")
class McpToolRegistrationTest(unittest.TestCase):
    def _tools(self):
        from storydb.mcp.server import create_server

        return {tool.name: tool for tool in asyncio.run(create_server().list_tools())}

    def test_nine_public_functions_are_exposed(self):
        tools = self._tools()
        self.assertEqual(len(tools), 9)
        self.assertEqual(
            set(tools),
            {
                "build_prototype",
                "build_story",
                "arrange",
                "render",
                "abstract_template",
                "instantiate_template",
                "build_video_story",
                "build_video_prototype",
                "video_add_episode",
            },
        )

    def test_video_build_tools_expose_debug_switches(self):
        tools = self._tools()
        expected = {
            "source",
            "db_path",
            "overwrite",
            "work_dir",
            "use_llm",
            "skip_vlm",
            "skip_ocr",
            "reuse_cache",
        }
        for name in ("build_video_story", "build_video_prototype"):
            properties = set(tools[name].inputSchema["properties"])
            self.assertLessEqual(expected, properties)

    def test_video_add_episode_exposes_merge_options(self):
        tools = self._tools()
        properties = set(tools["video_add_episode"].inputSchema["properties"])
        self.assertLessEqual(
            {"source", "db_path", "draft_id", "episode_no", "merge_workers", "keep_work_db"},
            properties,
        )


if __name__ == "__main__":
    unittest.main()
