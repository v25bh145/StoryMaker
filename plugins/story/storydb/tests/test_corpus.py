"""EPUB 解析：按 OPF spine 排序、标题取 NCX，不按文件名猜。"""
from __future__ import annotations

import pathlib
import tempfile
import unittest
import zipfile

from storydb import corpus


def _epub(path: pathlib.Path) -> pathlib.Path:
    opf = """<?xml version="1.0"?>
<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:title>测试剧</dc:title></metadata>
<manifest>
<item id="c2" href="chapter2.html" media-type="application/xhtml+xml"/>
<item id="c3" href="chapter3.html" media-type="application/xhtml+xml"/>
</manifest>
<spine><itemref idref="c2"/><itemref idref="c3"/></spine></package>"""
    ncx = """<?xml version="1.0"?>
<ncx><navMap>
<navPoint><navLabel><text>序幕</text></navLabel><content src="chapter2.html"/></navPoint>
<navPoint><navLabel><text>第一幕</text></navLabel><content src="chapter3.html"/></navPoint>
</navMap></ncx>"""
    body = "<html><body>" + "".join(f"<p>{i}、这是第{i}段正文，足够长以免被当作封面跳过。</p>"
                                    * 20 for i in range(1, 4)) + "</body></html>"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("OPS/book.opf", opf)
        z.writestr("OPS/fb.ncx", ncx)
        z.writestr("OPS/chapter2.html", body)
        z.writestr("OPS/chapter3.html", body)
    return path


def _boxset(path: pathlib.Path) -> pathlib.Path:
    """一册三卷：每卷一张版权页（书名：X）+ 一章正文 + 一张目录页。"""
    items, spine, files = [], [], {}
    for i in (1, 2, 3):
        items.append(f'<item id="cp{i}" href="cp{i}.html" media-type="application/xhtml+xml"/>'
                     f'<item id="toc{i}" href="toc{i}.html" media-type="application/xhtml+xml"/>'
                     f'<item id="b{i}" href="b{i}.html" media-type="application/xhtml+xml"/>')
        spine += [f'<itemref idref="cp{i}"/>', f'<itemref idref="toc{i}"/>',
                  f'<itemref idref="b{i}"/>']
        files[f"OPS/cp{i}.html"] = (f"<html><body><p>版权信息</p><p>书名：卷{i}</p></body></html>")
        toc = "".join(f"<p>第{k}章 标题{k}</p>" for k in range(1, 9))
        files[f"OPS/toc{i}.html"] = f"<html><body>{toc}</body></html>"
        files[f"OPS/b{i}.html"] = ("<html><body>"
                                   + "".join(f"<p>这是第{i}卷第{j}段正文，足够长以通过过滤。</p>"
                                             * 12 for j in range(3))
                                   + "</body></html>")
    opf = ('<?xml version="1.0"?><package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
           "<dc:title>合订本</dc:title></metadata><manifest>"
           + "".join(items) + "</manifest><spine>" + "".join(spine) + "</spine></package>")
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("OPS/book.opf", opf)
        for name, text in files.items():
            z.writestr(name, text)
    return path


def _nested(path: pathlib.Path) -> pathlib.Path:
    """属性顺序为 href 在前的 OPF + 嵌套编号的 NCX（如 第一话 -> 1/2）。"""
    items = "".join(
        f'<item href="Text/s{i}.xhtml" id="s{i}" media-type="application/xhtml+xml"/>'
        for i in (1, 2, 3))
    spine = "".join(f'<itemref idref="s{i}"/>' for i in (1, 2, 3))
    opf = (f'<?xml version="1.0"?><package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
           f"<dc:title>嵌套</dc:title></metadata><manifest>{items}</manifest>"
           f"<spine>{spine}</spine></package>")
    ncx = """<?xml version="1.0"?><ncx><navMap>
<navPoint><navLabel><text>第一话</text></navLabel><content src="Text/s1.xhtml"/>
  <navPoint><navLabel><text>1</text></navLabel><content src="Text/s2.xhtml"/></navPoint>
  <navPoint><navLabel><text>2</text></navLabel><content src="Text/s3.xhtml"/></navPoint>
</navPoint></navMap></ncx>"""
    body = "<html><body>" + "".join("<p>这一行的正文足够长，不会被当成封面或版权页跳过。</p>"
                                    * 20) + "</body></html>"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("OPS/content.opf", opf)
        z.writestr("OPS/toc.ncx", ncx)
        for i in (1, 2, 3):
            z.writestr(f"OPS/Text/s{i}.xhtml", body)
    return path


class EpubTest(unittest.TestCase):
    def test_spine_order_and_ncx_titles(self):
        with tempfile.TemporaryDirectory() as d:
            p = _epub(pathlib.Path(d) / "test.epub")
            title, ch = corpus.epub_chapters(p)
        self.assertEqual(title, "测试剧")
        self.assertEqual([c["title"] for c in ch], ["序幕", "第一幕"])
        self.assertEqual([c["ordinal"] for c in ch], [1, 2])
        self.assertTrue(all(c["text"].strip() for c in ch))


    def test_boxset_splits_into_volumes(self):
        with tempfile.TemporaryDirectory() as d:
            p = _boxset(pathlib.Path(d) / "box.epub")
            title, books = corpus.epub_books(p)
            chs = corpus.flatten_books(books)
        self.assertEqual(title, "合订本")
        self.assertEqual([b["title"] for b in books], ["卷1", "卷2", "卷3"])
        self.assertEqual([len(b["chapters"]) for b in books], [1, 1, 1])  # 目录页被过滤
        self.assertEqual([c["ordinal"] for c in chs], [1, 2, 3])
        self.assertEqual([c["vol"] for c in chs], [1, 2, 3])

    def test_href_before_id_and_nested_labels(self):
        with tempfile.TemporaryDirectory() as td:
            path = _nested(pathlib.Path(td) / "n.epub")
            _, books = corpus.epub_books(path)
            chapters = books[0]["chapters"]
            self.assertEqual(len(chapters), 3)
            self.assertEqual(chapters[1]["title"], "第一话 · 1")
            self.assertEqual(chapters[2]["title"], "第一话 · 2")


    def test_back_matter_titles(self):
        for t in ("后记", " 内 容 简 介 ", "关于最后两分钟", "相关影视作品", "附录：年表"):
            self.assertTrue(corpus.is_back_matter(t), t)
        for t in ("序章", "楔子", "尾声", "第一话 樱花抄 · 1"):
            self.assertFalse(corpus.is_back_matter(t), t)

    def test_make_chapters_drops_back_matter(self):
        pages = [("a.xhtml", ["后记"] + ["正文" * 200]),
                 ("b.xhtml", ["第一话"] + ["正文" * 200])]
        chapters = corpus._make_chapters(pages, {})
        self.assertEqual([c["title"] for c in chapters], ["第一话"])



if __name__ == "__main__":
    unittest.main()
