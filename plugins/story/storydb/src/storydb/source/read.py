"""读取 txt/epub 并转成 SourceBook。"""
from __future__ import annotations

import re
import zipfile
from dataclasses import replace
from pathlib import Path

from storydb.errors import SourceError
from storydb.source.matter import filter_text, is_matter_heading
from storydb.source.model import SourceBook
from storydb.source.segment import build_from_volumes, parse_text
from storydb.types import Warning as StoryWarning


def _decode(raw: bytes, path: Path) -> str:
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "big5"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise SourceError("无法识别文本编码", details={"path": str(path)})


def _meta(text: str, pattern: str) -> str | None:
    match = re.search(pattern, "\n".join(text.splitlines()[:80]), re.M)
    return match.group(1).strip() if match else None


def _read_txt(path: Path, *, max_chapter_chars: int, partition_chars: int, tokens_per_char: float) -> SourceBook:
    raw = path.read_bytes()
    text = _decode(raw, path)
    title = path.stem
    author = _meta(text, r"^\s*(?:作者|作\s*者|Author)\s*[:：]\s*(.+?)\s*$")
    declared_title = _meta(text, r"^\s*(?:书名|書名|Title)\s*[:：]\s*(.+?)\s*$")
    if declared_title:
        title = declared_title
    text, removed = filter_text(text)
    book = parse_text(
        text,
        title=title,
        author=author,
        path=path,
        max_chapter_chars=max_chapter_chars,
        partition_chars=partition_chars,
        tokens_per_char=tokens_per_char,
    )
    return _with_filter_warning(book, removed)


def _with_filter_warning(book: SourceBook, removed: int) -> SourceBook:
    if not removed:
        return book
    warning = StoryWarning(code="source.matter_filtered", message="已筛除原文中的广告、摘要或出版附录",
                           context={"removed": removed})
    return replace(book, warnings=book.warnings + (warning,))


def _epub_author(path: Path) -> str | None:
    try:
        with zipfile.ZipFile(path) as archive:
            opf = next((name for name in archive.namelist() if name.lower().endswith(".opf")), None)
            if not opf:
                return None
            xml = archive.read(opf).decode("utf-8", "ignore")
            match = re.search(r"<dc:creator[^>]*>(.*?)</dc:creator>", xml, re.S)
            if not match:
                return None
            return re.sub(r"<[^>]+>", "", match.group(1)).strip() or None
    except (OSError, zipfile.BadZipFile):
        return None


_CHAPTER_HEADING = re.compile(r"^\s*第[〇零一二三四五六七八九十百千两0-9]+章")
_STORY_START = re.compile(r"^\s*(序章|楔子|引子|序幕)")
_STORY_END = re.compile(r"^\s*(尾声|终章|结局|大结局)")


def _first_line(text: str) -> str:
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return ""


def _story_head(title: str, text: str) -> str:
    """跳过 EPUB 每章开头重复的书名行，返回真正的章节标题/正文首行。"""
    repeated = title.strip()
    for line in text.splitlines():
        head = line.strip()
        if not head or head == repeated:
            continue
        return head
    return ""


def _is_story_chapter(title: str, text: str) -> bool:
    head = _story_head(title, text)
    return bool(_CHAPTER_HEADING.match(head) or _STORY_START.match(head))


def _is_story_end(title: str, text: str) -> bool:
    head = _story_head(title, text)
    return bool(_CHAPTER_HEADING.match(head) or _STORY_END.match(head))


def _trim_front_back_matter(
    volumes: list[tuple[str, list[tuple[str, str]]]],
) -> tuple[list[tuple[str, list[tuple[str, str]]]], list[StoryWarning]]:
    """去掉 EPUB 中明显的译序/版权/后记/年谱等非正文章节。

    只在能识别出“第X章/序章/楔子/尾声/终章”时启用；识别不到就原样保留。
    这样不会误伤《流浪地球》这种用“1、刹车时代”分章的书。
    """
    flat = [chapter for _, chapters in volumes for chapter in chapters]
    if not flat:
        return volumes, []
    markers = [_is_story_chapter(title, text) for title, text in flat]
    if not any(markers):
        return volumes, []
    start = markers.index(True)
    end = len(flat) - 1
    while end >= start and not _is_story_end(*flat[end]):
        end -= 1
    if end < start:
        end = len(flat) - 1
    warnings: list[StoryWarning] = []
    dropped = [_story_head(title, text) or title for title, text in flat[:start]]
    dropped += [_story_head(title, text) or title for title, text in flat[end + 1 :]]
    if dropped:
        warnings.append(
            StoryWarning(
                code="source.matter_trimmed",
                message=f"已跳过 {len(dropped)} 个非正文章节：" + "、".join(dropped[:8]),
            )
        )
    trimmed: list[tuple[str, list[tuple[str, str]]]] = []
    cursor = 0
    for volume_title, chapters in volumes:
        kept: list[tuple[str, str]] = []
        for chapter in chapters:
            if start <= cursor <= end:
                kept.append(chapter)
            cursor += 1
        if kept:
            trimmed.append((volume_title, kept))
    return trimmed, warnings


def _read_epub(path: Path, *, max_chapter_chars: int, partition_chars: int, tokens_per_char: float) -> SourceBook:
    from storydb import corpus

    try:
        title, books = corpus.epub_books(path)
    except (OSError, zipfile.BadZipFile, KeyError) as exc:
        raise SourceError("epub 无法读取", details={"path": str(path)}) from exc
    except SystemExit as exc:
        raise SourceError(str(exc), details={"path": str(path)}) from exc

    volumes: list[tuple[str, list[tuple[str, str]]]] = []
    for book in books:
        chapters = [(str(ch.get("title") or ""), str(ch.get("text") or "")) for ch in book.get("chapters", [])]
        volumes.append((str(book.get("title") or title), chapters))

    if not any(chapters for _, chapters in volumes):
        try:
            title, chapters = corpus.epub_chapters(path)
        except (OSError, zipfile.BadZipFile, KeyError) as exc:
            raise SourceError("epub 没有解析出正文", details={"path": str(path)}) from exc
        except SystemExit as exc:
            raise SourceError(str(exc), details={"path": str(path)}) from exc
        volumes = [(title, [(str(ch.get("title") or ""), str(ch.get("text") or "")) for ch in chapters])]

    volumes, trim_warnings = _trim_front_back_matter(volumes)
    cleaned = []
    removed = 0
    for volume_title, chapters in volumes:
        kept = []
        for chapter_title, text in chapters:
            if is_matter_heading(chapter_title) or is_matter_heading(_story_head(chapter_title, text)):
                removed += 1
                continue
            text, lines = filter_text(text)
            removed += lines
            if text.strip():
                kept.append((chapter_title, text))
        if kept:
            cleaned.append((volume_title, kept))
    book = build_from_volumes(
        cleaned,
        title=title or path.stem,
        author=_epub_author(path),
        path=path,
        max_chapter_chars=max_chapter_chars,
        partition_chars=partition_chars,
        tokens_per_char=tokens_per_char,
    )
    if trim_warnings:
        book = replace(book, warnings=book.warnings + tuple(trim_warnings))
    return _with_filter_warning(book, removed)


def read_source(path: str | Path, *, max_chapter_chars: int = 12000, partition_chars: int = 98461, tokens_per_char: float = 0.65) -> SourceBook:
    """读取 .txt/.md/.text/.epub；失败抛 SourceError，不调用 sys.exit。"""
    source = Path(path).expanduser()
    if not source.exists():
        raise SourceError("源文件不存在", details={"path": str(source)})
    if not source.is_file():
        raise SourceError("源路径不是文件", details={"path": str(source)})
    source = source.resolve()
    suffix = source.suffix.lower()
    if suffix == ".epub":
        return _read_epub(source, max_chapter_chars=max_chapter_chars, partition_chars=partition_chars, tokens_per_char=tokens_per_char)
    if suffix not in {".txt", ".text", ".md", ".markdown", ""}:
        raise SourceError("不支持的源文件格式", details={"path": str(source), "suffix": suffix})
    return _read_txt(source, max_chapter_chars=max_chapter_chars, partition_chars=partition_chars, tokens_per_char=tokens_per_char)
