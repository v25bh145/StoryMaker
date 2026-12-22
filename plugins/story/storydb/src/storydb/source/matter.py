"""Recognize explicit publication and promotional matter before extraction."""
from __future__ import annotations

import re

_HEADING = re.compile(
    r"(?:摘要|内容简介|作品简介|故事梗概|剧情简介|前情提要|版权信息|版权声明|作者简介|"
    r"译者序|出版说明|目录|目錄|广告|廣告|致谢|致謝|鸣谢|鳴謝|特别鸣谢|后记|後記|"
    r"synopsis|summary|recap|about the author|copyright(?: information)?|table of contents|"
    r"advertisements?|acknowledg(?:e)?ments?|credits|transcriber.s notes?)",
    re.IGNORECASE,
)
_PROMO = re.compile(
    r"^(?:(?:\[|【)(?:广告|廣告|ad(?:vertisement)?)(?:\]|】)|"
    r"(?:广告|廣告|内容简介|剧情简介|前情提要|致谢|特别鸣谢)\s*[:：]|"
    r"(?:请|歡迎|欢迎)(?:关注|關注|订阅|訂閱)(?:本书|本書|公众号|公眾號|频道|頻道)|"
    r"(?:本作品|本故事)(?:纯属|純屬)虚构|由.{1,40}(?:独家|獨家)赞助播出|"
    r"(?:this (?:episode|video) is sponsored by|previously on\s+|subscribe to our channel\b))",
    re.IGNORECASE,
)
_GUTENBERG = re.compile(r"^\*\*\*\s*(START|END) OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b", re.I)
_STORY_HEADING = re.compile(r"^(?:第.{1,12}[章节節回卷部]|(?:chapter|book|part)\s+[\divxlcdm]+\b)", re.I)
_BACK_MATTER = re.compile(r"(?:致谢|致謝|鸣谢|鳴謝|特别鸣谢|后记|後記|acknowledg(?:e)?ments?|credits|transcriber.s notes?)", re.I)


def is_matter_heading(text: str) -> bool:
    return bool(_HEADING.fullmatch(text.strip().strip("#[]【】 ：:")))


def is_back_matter_heading(text: str) -> bool:
    return bool(_BACK_MATTER.fullmatch(text.strip().strip("#[]【】 ：:")))


def is_promo_line(text: str) -> bool:
    return bool(_PROMO.match(text.strip()))


def filter_text(text: str) -> tuple[str, int]:
    lines = text.splitlines(keepends=True)
    removed = 0
    start, end = 0, len(lines)
    for index, line in enumerate(lines):
        marker = _GUTENBERG.match(line.strip())
        if not marker:
            continue
        if marker[1].upper() == "START":
            start = index + 1
        elif index > start:
            end = index
            break
    removed += start + len(lines) - end
    first_story = next((index for index in range(start, end) if _STORY_HEADING.match(lines[index].strip())), end)
    kept = []
    index = start
    while index < end:
        line = lines[index]
        if is_matter_heading(line):
            if index < first_story < end:
                stop = first_story
            elif is_back_matter_heading(line) and index >= start + (end - start) * 0.8:
                stop = end
            else:
                stop = index + 1
                while stop < end and not lines[stop].strip():
                    stop += 1
                while stop < end and lines[stop].strip() and not _STORY_HEADING.match(lines[stop].strip()):
                    stop += 1
            removed += stop - index
            index = stop
            continue
        if is_promo_line(line):
            removed += 1
        else:
            kept.append(line)
        index += 1
    return "".join(kept), removed
