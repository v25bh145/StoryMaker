"""evidence → 原文 offset。只做确定性字符串操作，不调 LLM。"""
from __future__ import annotations

PREFIX_CUTS = (12, 10, 8, 6)
_BRACKETS = set("（）()〔〕［］【】[]")
_SKIP = _BRACKETS | set(" \t\r\n")


def locate(text: str, quote: str) -> tuple[int, int]:
    """返回 (start, end)；找不到返回 (-1, -1)。

    先精确查找，失败后按前缀 12/10/8/6 逐级截断。与旧 core.locate 语义一致，
    但调用方拿到 (-1,-1) 后必须显式回退并记 Warning，不能静默当成命中。
    """
    if not quote:
        return -1, -1
    q = quote.strip()
    if not q:
        return -1, -1
    index = text.find(q)
    if index >= 0:
        return index, index + len(q)
    for cut in PREFIX_CUTS:
        if len(q) > cut:
            index = text.find(q[:cut])
            if index >= 0:
                return index, index + cut
    return -1, -1


def locate_ignoring_brackets(text: str, quote: str) -> tuple[int, int]:
    """忽略括号与空白后再定位，返回原文中的 (start, end)。

    只用于 evidence：模型常把台词和括号里的舞台说明拼成一句（如把
    ``四凤！（跑）`` 写成 ``四凤！跑``）。匹配成功后调用方应把 evidence
    还原成原文切片，保证落库的仍是逐字原文。
    """
    if not quote:
        return -1, -1
    normalized_text: list[str] = []
    original_index: list[int] = []
    for index, char in enumerate(text):
        if char in _SKIP:
            continue
        normalized_text.append(char)
        original_index.append(index)
    normalized_quote = "".join(char for char in quote if char not in _SKIP)
    if len(normalized_quote) < 3:
        return -1, -1
    offset = "".join(normalized_text).find(normalized_quote)
    if offset < 0:
        return -1, -1
    start = original_index[offset]
    end = original_index[offset + len(normalized_quote) - 1] + 1
    while end < len(text) and text[end] in _BRACKETS:
        end += 1
    return start, end


def locate_partial(text: str, quote: str, min_length: int = 10) -> tuple[int, int]:
    """用 quote 的最长唯一子串定位，返回原文中的 (start, end)。

    只用于 evidence 的最后兜底：模型可能把说话人写错（如把“姐姐”写成
    “弟弟”），但后半句仍逐字来自原文。要求匹配子串至少 min_length 字且
    在原文中只出现一次，避免锚到错误位置。
    """
    if not quote:
        return -1, -1
    best = ""
    length = len(quote)
    for start in range(length):
        if length - start <= len(best):
            break
        for end in range(length, start + min_length - 1, -1):
            candidate = quote[start:end]
            if len(candidate) <= len(best):
                break
            if candidate in text:
                if len(candidate) > len(best):
                    best = candidate
                break
    if len(best) < min_length:
        return -1, -1
    first = text.find(best)
    if first < 0 or text.find(best, first + 1) >= 0:
        return -1, -1
    return first, first + len(best)


def locate_unique(text: str, quote: str) -> tuple[int, int] | None:
    """只接受唯一精确命中；多处命中或找不到返回 None。"""
    if not quote:
        return None
    q = quote.strip()
    if not q:
        return None
    first = text.find(q)
    if first < 0:
        return None
    if text.find(q, first + 1) >= 0:
        return None
    return first, first + len(q)


def locate_prefix(text: str, quote: str, *, cut: int = 12) -> tuple[int, int] | None:
    """只做一次指定长度的前缀定位；用于需要记录置信度的场景。"""
    if not quote or cut <= 0:
        return None
    q = quote.strip()
    if not q:
        return None
    prefix = q[:cut]
    index = text.find(prefix)
    if index < 0:
        return None
    return index, index + len(prefix)
