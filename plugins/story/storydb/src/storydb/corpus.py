#!/usr/bin/env python3
"""抓取公版小说正文并清洗成「章 → 纯文本」的 JSON。

用法:
    python3 -m storydb.corpus --book luotuo --chapters 10

《骆驼祥子》1936 年首版，老舍 1966 年去世，中国大陆著作权保护期 50 年，
已于 2016 年底期满进入公有领域。文本取自中文维基文库（CC BY-SA），
此处仅用于本地技术验证，不再分发原文。
"""
from __future__ import annotations

import argparse
import html
import json
import pathlib
import re
import time
import urllib.parse
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]

API = "https://zh.wikisource.org/w/api.php"
UA = "storydb-research/0.1 (local prototype; contact: local)"
BOOKS = {
    # code: (维基文库页面前缀, 书名)
    "luotuo": ("駱駝祥子", "骆驼祥子"),
}

NAV_PAT = re.compile(
    r"^(目录|◀上一章|下一章▶|上一章|下一章|[一二三四五六七八九十百]+|"
    r"骆驼祥子|駱駝祥子)$"
)


def api_get(params: dict) -> dict:
    params = {**params, "format": "json", "formatversion": "2"}
    url = API + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))
    raise RuntimeError("unreachable")


def html_to_text(raw: str) -> str:
    t = re.sub(r"<script.*?</script>", "", raw, flags=re.S)
    t = re.sub(r"<style.*?</style>", "", t, flags=re.S)
    t = re.sub(r"<br\s*/?>", "\n", t)
    t = re.sub(r"</(p|div|h\d|li)>", "\n", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html.unescape(t)
    return t


def clean(body: str) -> str:
    lines = [ln.strip() for ln in body.split("\n")]
    # 去掉首部导航：从「下一章▶」之后开始
    try:
        start = max(i for i, ln in enumerate(lines[:12]) if ln in ("下一章▶", "下一章"))
        lines = lines[start + 1:]
    except ValueError:
        pass
    # 去掉尾部导航
    while lines and (not lines[-1] or NAV_PAT.match(lines[-1])):
        lines.pop()
    # 去掉脚注块（以 ①②… 开头的连续行）
    foot = re.compile(r"^[①-⑳]")
    for i, ln in enumerate(lines):
        if foot.match(ln):
            lines = lines[:i]
            break
    out = []
    for ln in lines:
        if NAV_PAT.match(ln):
            continue
        out.append(ln)
    text = "\n".join(out)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text


# --------------------------------------------------------------------------- #
# EPUB：本地文件，按 spine/文件名顺序切章
# --------------------------------------------------------------------------- #
AD_PAT = re.compile(r"本书由|小编微信|免费电子书|行行整理|www\.|https?://|公众号")
JUNK = {"未知", "Contents", "目录", "untitled"}


def _epub_text(raw: str) -> list[str]:
    t = re.sub(r"<script.*?</script>", "", raw, flags=re.S)
    t = re.sub(r"<style.*?</style>", "", t, flags=re.S)
    t = re.sub(r"<br\s*/?>", "\n", t)
    t = re.sub(r"</(p|div|h\d|li)>", "\n", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html.unescape(t).replace("\u3000", "").replace("\xa0", " ")
    lines = [ln.strip() for ln in t.split("\n")]
    return [ln for ln in lines if ln and ln not in JUNK and not AD_PAT.search(ln)]


def _opf_spine(z: zipfile.ZipFile, opf: str) -> tuple[list[str], dict[str, str]]:
    """按 OPF spine 顺序返回 (href 列表, href→章节标题)。标题取 NCX 的 navLabel。"""
    base = opf.rsplit("/", 1)[0] + "/" if "/" in opf else ""
    xml = z.read(opf).decode("utf-8", "ignore")
    hrefs: dict[str, str] = {}
    for tag in re.findall(r"<item\s[^>]*>", xml):
        mid = re.search(r'id="([^"]+)"', tag)
        mhref = re.search(r'href="([^"]+)"', tag)
        if mid and mhref:
            hrefs[mid.group(1)] = mhref.group(1)
    order = re.findall(r'<itemref[^>]*idref="([^"]+)"', xml)
    labels: dict[str, str] = {}
    ncx = next((n for n in z.namelist() if n.lower().endswith(".ncx")), None)
    if ncx:
        nxml = z.read(ncx).decode("utf-8", "ignore")
        stack: list[str] = []
        cur: str | None = None
        for tok in re.finditer(r"<navPoint\b|</navPoint>|<text>(.*?)</text>"
                               r'|<content[^>]*src="([^"]+)"', nxml, re.S):
            if tok.group(0).startswith("<navPoint"):
                stack.append(cur or "")
            elif tok.group(0).startswith("</navPoint"):
                if stack:
                    stack.pop()
                cur = None
            elif tok.group(1) is not None:
                cur = html.unescape(re.sub(r"<[^>]+>", "", tok.group(1))).strip()
                if cur and stack:
                    stack[-1] = cur
            elif tok.group(2):
                src = tok.group(2)
                label = cur or ""
                parent = stack[-2] if len(stack) >= 2 else ""
                if label.isdigit() and parent:
                    label = f"{parent} · {label}"
                labels[(base + src).lstrip("./")] = label
                cur = None
    docs = [(base + hrefs[i]).lstrip("./") for i in order if i in hrefs]
    return docs, labels


_SKIP_TITLE = {"contents", "目录", "目 录", "脚注", "版权信息", "版权页"}

# 非正文页：标题归一化（去空白/标点）后按前缀命中。注意「序章/楔子/尾声」是正文，不能误杀。
_BACK_MATTER = ("后记", "译后记", "代后记", "序言", "前言", "引言", "简介", "内容简介",
                "作者简介", "相关影视作品", "关于最后", "关于本书", "附录", "致谢",
                "出版说明", "名词解释", "大事记", "年表", "注释")


def is_back_matter(title: str) -> bool:
    """判断一个章节标题是不是后记/简介/影视资料这类非正文页。"""
    t = re.sub(r"[\s:：、.．·\-—_()（）\[\]【】]+", "", title or "")
    if not t:
        return False
    if t.startswith(("序章", "楔子", "尾声", "终章", "番外")):
        return False
    low = t.lower()
    return any(low.startswith(k) or low == k for k in _BACK_MATTER)


def _make_chapters(pages: list[tuple[str, list[str]]], labels: dict[str, str]) -> list[dict]:
    """把 spine 页切成章：跳过封面/版权/目录/脚注页；标题优先 NCX，其次正文首行。"""
    chapters: list[dict] = []
    for n, lines in pages:
        if not lines or len("".join(lines)) < 300:
            continue
        head0 = lines[0].strip()
        if head0.lower() in _SKIP_TITLE or "获奖感言" in head0 or is_back_matter(head0):
            continue
        # 目录页：连续列出多章标题，正文不可能这样
        if sum(1 for ln in lines
               if re.match(r"^第[〇零一二三四五六七八九十百千两0-9]{1,6}[章部节]", ln)) >= 3:
            continue
        label = labels.get(n) or labels.get(n.rsplit("/", 1)[-1])
        chapters.append({"ordinal": len(chapters) + 1,
                         "title": label or head0,
                         "text": "\n".join(lines)})
    return chapters


def epub_books(path) -> tuple[str, list[dict]]:
    path = pathlib.Path(path)
    """把合集类 epub 拆成多本：按「版权页 书名：xxx」切卷；只有一本时退回单本。

    三体全集这类一册三卷的 epub，版权页会写明「书名：三体1/2/3」，
    用它可以稳定切出三个 manuscript，而不是把三本书混成一本。
    """
    z = zipfile.ZipFile(path)
    book_title = path.stem
    opf = next((n for n in z.namelist() if n.endswith(".opf")), None)
    docs: list[str] = []
    labels: dict[str, str] = {}
    if opf:
        xml = z.read(opf).decode("utf-8", "ignore")
        m = re.search(r"<dc:title[^>]*>(.*?)</dc:title>", xml, re.S)
        if m:
            book_title = html.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip()
        docs, labels = _opf_spine(z, opf)
    if not docs:
        docs = sorted(n for n in z.namelist()
                      if re.match(r".*[/]?(part|chapter)\d+(_split_\d+)?\.html?$", n, re.I))

    pages = [(n, _epub_text(z.read(n).decode("utf-8", "ignore")))
             for n in docs if n in z.namelist()]

    starts: list[tuple[int, str]] = []
    for idx, (_, lines) in enumerate(pages):
        joined = "\n".join(lines)
        if "版权" not in joined[:30]:
            continue
        m = re.search(r"书名[:：]\s*([^\s\n]+)", joined)
        if m:
            starts.append((idx, m.group(1).strip()))

    if len(starts) < 2:
        return book_title, [{"title": book_title,
                             "chapters": _make_chapters(pages, labels)}]
    books: list[dict] = []
    for k, (idx, title) in enumerate(starts):
        end = starts[k + 1][0] if k + 1 < len(starts) else len(pages)
        books.append({"title": title, "chapters": _make_chapters(pages[idx:end], labels)})
    return book_title, books


def epub_chapters(path) -> tuple[str, list[dict]]:
    path = pathlib.Path(path)
    """按 OPF spine 顺序取正文，标题优先用 NCX 的 navLabel。"""
    z = zipfile.ZipFile(path)
    chapters: list[dict] = []
    title = path.stem
    opf = next((n for n in z.namelist() if n.endswith(".opf")), None)
    docs: list[str] = []
    labels: dict[str, str] = {}
    if opf:
        m = re.search(r"<dc:title[^>]*>(.*?)</dc:title>",
                      z.read(opf).decode("utf-8", "ignore"), re.S)
        if m:
            title = html.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip()
        docs, labels = _opf_spine(z, opf)
    if not docs:                                # 没有 OPF 就退回按文件名排
        docs = sorted(n for n in z.namelist()
                      if re.match(r".*[/]?(part|chapter)\d+(_split_\d+)?\.html?$", n, re.I))
    for n in docs:
        if n not in z.namelist():
            continue
        lines = _epub_text(z.read(n).decode("utf-8", "ignore"))
        if len("".join(lines)) < 300:           # 封面 / 目录 / 分隔页
            continue
        head = next((ln for ln in lines if re.match(r"^\d+[、.．]\s*\S", ln)), None)
        label = labels.get(n) or labels.get(n.rsplit("/", 1)[-1])
        body = lines[1:] if head and lines[0] == head else lines
        chapters.append({"ordinal": len(chapters) + 1,
                         "title": label or head or f"第{len(chapters) + 1}部分",
                         "text": "\n".join(body)})
    if not chapters:
        raise SystemExit(f"{path}: 没有解析出正文（检查 epub 是否为纯图片版）")
    return title, chapters


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--book", default="luotuo")
    ap.add_argument("--chapters", type=int, default=10)
    ap.add_argument("--epub", default=None, help="从本地 epub 抽章，替代在线抓取")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    if args.epub:
        epub = pathlib.Path(args.epub)
        title, books = epub_books(epub)
        if len(books) == 1:
            books[0]["title"] = title
        for bk in books:
            print(f"[{bk['title']}] {len(bk['chapters'])} 章 / "
                  f"{sum(len(c['text']) for c in bk['chapters'])} 字")
            for c in bk["chapters"]:
                print(f"  ch{c['ordinal']:02d} {len(c['text']):>7} chars  {c['title'][:40]}")
        _write(args.book, title, books, args.out, f"epub:{epub.name}")
        return

    prefix, title = BOOKS[args.book]
    chapters = []
    for n in range(1, args.chapters + 1):
        d = api_get({"action": "parse", "page": f"{prefix}/{n}",
                     "prop": "text", "variant": "zh-hans"})
        if "error" in d:
            raise SystemExit(f"chapter {n}: {d['error']}")
        text = clean(html_to_text(d["parse"]["text"]))
        chapters.append({"ordinal": n, "title": f"第{n}章", "text": text})
        print(f"ch{n:02d} {len(text):>6} chars")
        time.sleep(0.6)

    _write(args.book, title, chapters, args.out, "zh.wikisource.org")


def flatten_books(books: list[dict]) -> list[dict]:
    """把多卷章节拍平成一条序列，ordinal 全书连续，并记 vol/vol_no。"""
    n = 0
    out: list[dict] = []
    for vi, b in enumerate(books, 1):
        for ci, c in enumerate(b["chapters"], 1):
            n += 1
            c["ordinal"] = n
            c["vol"] = vi
            c["vol_no"] = ci
            out.append(c)
    return out


def _write(code: str, title: str, books: list[dict], out_path, source: str,
           license: str = "用户提供，仅本地处理") -> None:
    """写语料 JSON。books 为 [{title, chapters}]；单本也包成一条。"""
    chapters = flatten_books(books)
    full = "\n\n".join(c["text"] for c in chapters)
    offset = 0
    for c in chapters:
        c["char_start"] = offset
        c["char_end"] = offset + len(c["text"])
        offset = c["char_end"] + 2  # 章节间 "\n\n"
    out = pathlib.Path(out_path or (ROOT / "tmp" / f"{code}.json"))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "book": code,
        "title": title,
        "source": source,
        "license": license,
        "chapter_count": len(chapters),
        "total_chars": len(full),
        "books": books,
        "chapters": chapters,
        "full_text": full,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"→ {out}  {len(books)} 卷 / {len(chapters)} 章 / {len(full)} chars")


if __name__ == "__main__":
    main()
