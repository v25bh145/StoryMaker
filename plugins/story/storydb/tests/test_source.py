"""source：切章/切段/offset/locate/txt/epub。"""
from __future__ import annotations

import tempfile
import unittest
import zipfile
from pathlib import Path

from storydb.errors import SourceError
from storydb.source import (
    build_from_volumes,
    locate,
    locate_ignoring_brackets,
    locate_partial,
    locate_prefix,
    locate_unique,
    parse_text,
    read_source,
    split_sentences,
)

TXT = """第一卷 风起

第一章 初见

第一段：张三走进茶馆。

第二段：他看见李四。

第二章 再会

第二章正文。张三开口。

第二卷 云涌

第三章 转折

第三章正文。李四离开。
"""


class TextSourceTest(unittest.TestCase):
    def test_three_chapters_and_volumes(self):
        book = parse_text(TXT, title="测试书")
        self.assertEqual([v.title for v in book.volumes], ["第一卷 风起", "第二卷 云涌"])
        self.assertEqual(len(book.chapters), 3)
        self.assertEqual([c.index for c in book.chapters], [0, 1, 2])
        self.assertEqual([c.number for c in book.chapters], [1, 2, 1])
        self.assertEqual(book.chapters[0].title, "第一章 初见")
        self.assertIn("张三走进茶馆", book.chapters[0].text)
        for chapter in book.chapters:
            self.assertEqual(book.text[chapter.start:chapter.end], chapter.text)
            self.assertGreater(chapter.end, chapter.start)
            self.assertTrue(chapter.segments)
            for segment in chapter.segments:
                self.assertEqual(chapter.text[segment.start:segment.end], segment.text)

    def test_missing_headings_falls_back_with_warning(self):
        text = "第一段。\n\n" + ("很长的一段。" * 20) + "\n\n第三段。"
        book = parse_text(text, title="无题", max_chapter_chars=200)
        self.assertEqual(len(book.chapters), 1)
        self.assertTrue(any(w.code == "source.no_chapter_headings" for w in book.warnings))

    def test_long_chapter_is_segmented(self):
        text = "第一章\n\n" + "\n\n".join("第%d段。" % i + ("内容" * 80) for i in range(5))
        book = parse_text(text, title="长章", max_chapter_chars=300)
        self.assertEqual(len(book.chapters), 1)
        self.assertGreater(len(book.chapters[0].segments), 1)
        self.assertTrue(any(w.code == "source.long_chapter" for w in book.warnings))
        starts = [s.start for s in book.chapters[0].segments]
        self.assertEqual(starts, sorted(starts))

    def test_markdown_headings(self):
        book = parse_text("# 第一章\n\n正文。\n\n## 第二章\n\n更多正文。\n", title="md")
        self.assertEqual(len(book.chapters), 2)
        self.assertEqual(book.chapters[0].title, "第一章")

    def test_empty_text(self):
        book = parse_text("   ", title="空")
        self.assertEqual(book.chapters, ())
        self.assertTrue(any(w.code == "source.empty" for w in book.warnings))

    def test_epub_chapter_heading_is_not_a_sentence(self):
        book = build_from_volumes(
            [("卷一", [("1、刹车时代", "1、刹车时代\n我没见过黑夜。地球停转了。")])],
            title="测试书",
        )
        chapter = book.chapters[0]
        self.assertEqual(chapter.title, "1、刹车时代")
        self.assertEqual(chapter.text, "我没见过黑夜。地球停转了。")
        self.assertEqual(chapter.sentences[0].text, "我没见过黑夜。")
        self.assertEqual(book.sentences[0].text, "我没见过黑夜。")


class LocateTest(unittest.TestCase):
    def test_exact_and_prefix(self):
        text = "甲乙丙丁戊己庚辛壬癸子丑寅卯"
        self.assertEqual(locate(text, "丙丁"), (2, 4))
        self.assertEqual(locate(text, "甲乙丙丁戊己庚辛壬癸子丑寅卯EXTRA"), (0, 12))
        self.assertEqual(locate(text, "不存在"), (-1, -1))
        self.assertEqual(locate_unique(text, "丙丁"), (2, 4))
        self.assertIsNone(locate_unique("甲甲", "甲"))
        self.assertEqual(locate_prefix(text, "甲乙丙丁戊己庚辛壬癸子丑寅卯", cut=2), (0, 2))

    def test_bracket_insensitive(self):
        text = "甲乙！（跑）丙"
        self.assertEqual(locate_ignoring_brackets(text, "甲乙！跑"), (0, 6))
        self.assertEqual(locate_ignoring_brackets(text, "不存在"), (-1, -1))

    def test_partial(self):
        text = "甲说：我们明天去公园散步吧。"
        self.assertEqual(locate_partial(text, "乙说：我们明天去公园散步吧。"), (1, 14))
        self.assertEqual(locate_partial(text, "完全不同的一句话"), (-1, -1))


class SentenceSplitTest(unittest.TestCase):
    def test_punctuation_and_offsets(self):
        text = "甲乙。丙丁！戊己？庚辛。"
        sentences = split_sentences(text)
        self.assertEqual([item.index for item in sentences], [1, 2, 3, 4])
        self.assertEqual([item.text for item in sentences], ["甲乙。", "丙丁！", "戊己？", "庚辛。"])
        for item in sentences:
            self.assertEqual(text[item.start:item.end], item.text)

    def test_parenthetical_direction_stays_with_sentence(self):
        text = "甲乙！（跑）丙。"
        sentences = split_sentences(text)
        self.assertEqual([item.text for item in sentences], ["甲乙！（跑）", "丙。"])

    def test_long_sentence_is_split(self):
        sentences = split_sentences("甲" * 450)
        self.assertEqual(len(sentences), 2)
        self.assertLessEqual(len(sentences[0].text), 400)
        self.assertEqual(sum(len(item.text) for item in sentences), 450)


class ReadSourceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="storydb-source-"))

    def test_txt(self):
        path = self.tmp / "novel.txt"
        path.write_text(TXT, encoding="utf-8")
        book = read_source(path)
        self.assertEqual(book.title, "novel")
        self.assertEqual(len(book.chapters), 3)

    def test_epub(self):
        path = self.tmp / "book.epub"
        chapter_html = "<html><body><p>" + ("这是正文。" * 80) + "</p></body></html>"
        opf = """<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>测试 EPUB</dc:title><dc:creator>作者甲</dc:creator>
  </metadata>
  <manifest>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c3" href="c3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3"/></spine>
</package>"""
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("mimetype", "application/epub+zip")
            archive.writestr("META-INF/container.xml", "<container/>")
            archive.writestr("OEBPS/content.opf", opf)
            for name in ("c1.xhtml", "c2.xhtml", "c3.xhtml"):
                archive.writestr(f"OEBPS/{name}", chapter_html)
        book = read_source(path)
        self.assertEqual(book.title, "测试 EPUB")
        self.assertEqual(book.author, "作者甲")
        self.assertEqual(len(book.chapters), 3)

    def test_missing_and_unsupported(self):
        with self.assertRaises(SourceError):
            read_source(self.tmp / "missing.txt")
        path = self.tmp / "x.pdf"
        path.write_bytes(b"%PDF")
        with self.assertRaises(SourceError):
            read_source(path)


if __name__ == "__main__":
    unittest.main()
