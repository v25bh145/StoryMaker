"""字数口径：CJK 字符数 + 拉丁词数。"""
from __future__ import annotations

import re

_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_LATIN = re.compile(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*")


def count_units(text: str) -> int:
    return len(_CJK.findall(text)) + len(_LATIN.findall(text))
