"""把九个公共函数暴露为 MCP 工具（文本六个 + 视频三个）。

只在安装 `storydb[mcp]` 后可用；核心库不 import mcp。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from ..api import (
    abstract_template as _abstract_template,
    arrange as _arrange,
    build_prototype as _build_prototype,
    build_story as _build_story,
    build_video_prototype as _build_video_prototype,
    build_video_story as _build_video_story,
    instantiate_template as _instantiate_template,
    render as _render,
    video_add_episode as _video_add_episode,
)
from ..model_api import checked_models, text_model, vision_model
from ..types import (
    AddEpisodeOptions,
    ArrangeOptions,
    BuildOptions,
    RenderOptions,
    TemplateOptions,
    VideoBuildOptions,
)


def _video_options(
    *,
    overwrite: bool,
    work_dir: str | None,
    reuse_cache: bool,
    manuscript_title: str | None,
    episode_no: int,
    use_llm: bool,
    skip_ocr: bool,
    skip_vlm: bool,
) -> VideoBuildOptions:
    return VideoBuildOptions(
        overwrite=overwrite,
        work_dir=Path(work_dir).expanduser() if work_dir else None,
        reuse_cache=reuse_cache,
        manuscript_title=manuscript_title,
        episode_no=episode_no,
        use_llm=use_llm,
        skip_ocr=skip_ocr,
        skip_vlm=skip_vlm,
    )


def create_server(*, host: str = "127.0.0.1", port: int = 8000) -> Any:
    try:
        from mcp.server.fastmcp import FastMCP
    except ImportError as exc:  # pragma: no cover - 可选依赖
        raise RuntimeError(
            "MCP 适配层需要 mcp 1.x；请安装 `storydb[mcp]`"
        ) from exc

    server = FastMCP("storydb", host=host, port=port)

    @server.tool()
    def build_prototype(
        source: str,
        db_path: str,
        overwrite: bool = False,
        kind: str | None = None,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """从 txt/epub 抽取原型层（T0/T1/T2）。"""
        config = checked_models(models)
        return _build_prototype(
            Path(source),
            Path(db_path),
            llm=text_model(config),
            options=BuildOptions(overwrite=overwrite, kind=kind),
        ).to_dict()

    @server.tool()
    def build_story(
        source: str,
        db_path: str,
        overwrite: bool = False,
        kind: str | None = None,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """从 txt/epub 抽取原型层，并做忠实编排（T0/T1/T2/T3）。"""
        config = checked_models(models)
        return _build_story(
            Path(source),
            Path(db_path),
            llm=text_model(config),
            options=BuildOptions(overwrite=overwrite, kind=kind),
        ).to_dict()

    @server.tool()
    def arrange(
        db_path: str,
        prompt: str,
        report_path: str | None = None,
        models: dict[str, Any] | None = None,
        mode: str = "text",
        form: str | None = None,
    ) -> dict[str, Any]:
        """在已有原型 DB 上追加一份编排 manuscript。"""
        config = checked_models(models)
        return _arrange(
            Path(db_path),
            prompt,
            llm=text_model(config),
            options=ArrangeOptions(report_path=Path(report_path) if report_path else None, mode=mode, form=form),
        ).to_dict()

    @server.tool()
    def render(
        db_path: str,
        manuscript_ids: list[int],
        prompt: str,
        out_dir: str,
        include_heading: bool = True,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """按 manuscript 逐集生成正文，每集一个 markdown 文件。"""
        config = checked_models(models)
        return _render(
            Path(db_path),
            manuscript_ids,
            prompt,
            Path(out_dir),
            llm=text_model(config),
            options=RenderOptions(include_heading=include_heading),
        ).to_dict()

    @server.tool()
    def abstract_template(
        db_path: str,
        out_db: str,
        overwrite: bool = False,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """把完整原型抽象成同 schema 的模板 DB。"""
        config = checked_models(models)
        return _abstract_template(
            Path(db_path),
            Path(out_db),
            llm=text_model(config),
            options=TemplateOptions(overwrite=overwrite),
        ).to_dict()

    @server.tool()
    def instantiate_template(
        template_db: str,
        out_db: str,
        prompt: str,
        overwrite: bool = False,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """从模板 DB 与 prompt 生成一份完整原型 DB。"""
        config = checked_models(models)
        return _instantiate_template(
            Path(template_db),
            Path(out_db),
            prompt,
            llm=text_model(config),
            options=TemplateOptions(overwrite=overwrite),
        ).to_dict()

    @server.tool()
    def build_video_story(
        source: str,
        db_path: str | None = None,
        overwrite: bool = False,
        work_dir: str | None = None,
        manuscript_title: str | None = None,
        episode_no: int = 1,
        use_llm: bool = True,
        skip_ocr: bool = False,
        skip_vlm: bool = False,
        reuse_cache: bool = True,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """视频 → storyDB：P0–P9，写 T1/T2 与 T3 镜头/场/拍。

        ``db_path`` 省略时落在视频同级目录；``use_llm=False`` 走启发式（调试）。
        """
        config = checked_models(models)
        return _build_video_story(
            Path(source),
            Path(db_path) if db_path else None,
            llm=text_model(config),
            vlm=vision_model(config),
            options=_video_options(
                overwrite=overwrite,
                work_dir=work_dir,
                reuse_cache=reuse_cache,
                manuscript_title=manuscript_title,
                episode_no=episode_no,
                use_llm=use_llm,
                skip_ocr=skip_ocr,
                skip_vlm=skip_vlm,
            ),
        ).to_dict()

    @server.tool()
    def build_video_prototype(
        source: str,
        db_path: str | None = None,
        overwrite: bool = False,
        work_dir: str | None = None,
        manuscript_title: str | None = None,
        episode_no: int = 1,
        use_llm: bool = True,
        skip_ocr: bool = False,
        skip_vlm: bool = False,
        reuse_cache: bool = True,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """视频 → 原型：跑到 P8（实体与拍），不写 T3 镜头/场/拍。"""
        config = checked_models(models)
        return _build_video_prototype(
            Path(source),
            Path(db_path) if db_path else None,
            llm=text_model(config),
            vlm=vision_model(config),
            options=_video_options(
                overwrite=overwrite,
                work_dir=work_dir,
                reuse_cache=reuse_cache,
                manuscript_title=manuscript_title,
                episode_no=episode_no,
                use_llm=use_llm,
                skip_ocr=skip_ocr,
                skip_vlm=skip_vlm,
            ),
        ).to_dict()

    @server.tool()
    def video_add_episode(
        source: str,
        db_path: str,
        manuscript_id: int,
        episode_no: int | None = None,
        work_dir: str | None = None,
        use_llm: bool = True,
        skip_ocr: bool = False,
        skip_vlm: bool = False,
        reuse_cache: bool = True,
        merge_workers: int = 4,
        keep_work_db: bool = True,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """把一集新视频并入已有 v22 库；``manuscript_id`` 必须是 ``form='script'`` 的 manuscript。"""
        config = checked_models(models)
        return _video_add_episode(
            Path(source),
            Path(db_path),
            manuscript_id,
            llm=text_model(config),
            vlm=vision_model(config),
            options=AddEpisodeOptions(
                episode_no=episode_no,
                merge_workers=merge_workers,
                keep_work_db=keep_work_db,
                build_options=_video_options(
                    overwrite=False,
                    work_dir=work_dir,
                    reuse_cache=reuse_cache,
                    manuscript_title=None,
                    episode_no=episode_no or 1,
                    use_llm=use_llm,
                    skip_ocr=skip_ocr,
                    skip_vlm=skip_vlm,
                ),
            ),
        ).to_dict()

    return server


def main(argv: list[str] | None = None) -> None:
    import argparse

    parser = argparse.ArgumentParser(
        prog="python -m storydb.mcp",
        description="storyDB MCP 服务（默认 stdio，可选 sse / streamable-http）",
    )
    parser.add_argument(
        "--transport",
        choices=("stdio", "sse", "streamable-http"),
        default="stdio",
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args(argv)
    create_server(host=args.host, port=args.port).run(transport=args.transport)


__all__ = ["create_server", "main"]
