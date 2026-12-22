#!/usr/bin/env python3
"""校验 schema.sql 里的结构化注释。

格式（紧贴建表语句之上，逐行）：

    -- @table T1_2_entity | 实体：人、地点、物件、组织
    -- @col T1_2_entity.name | 实体名，故事里的主称呼
    -- @col T1_2_entity.kind | 实体类型 | 枚举: character=人物, location=地点

规则：
  1. 每张表必须有 @table；每个字段必须有 @col。
  2. 字段在 DDL 里有 `CHECK (col IN ('a','b'))` 时，注释必须带「枚举:」且每个取值有 `=含义`。

用法：
    python3 tools/schema_comments.py            # 校验，退出码 1 表示有缺口
    python3 tools/schema_comments.py --md       # 输出 Markdown 词典
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCHEMA = ROOT / "src" / "storydb" / "db" / "schema.sql"


def parse(path: Path = SCHEMA) -> dict[str, dict]:
    """返回 {表名: {"remark": str, "cols": {列名: {"remark": str, "enums": {值: 含义}}}}}"""
    text = path.read_text(encoding="utf-8")
    tables: dict[str, dict] = {}
    for line in text.splitlines():
        m = re.match(r"-- @table (\w+)(?: \| (.*))?$", line)
        if m:
            tables.setdefault(m.group(1), {"remark": m.group(2) or "", "cols": {}})
            continue
        m = re.match(r"-- @col (\w+)\.(\w+) \| ([^|]*)(?: \| 枚举: (.*))?$", line)
        if m:
            t, c, remark, enums = m.groups()
            parsed = {}
            for part in (enums or "").split(";"):
                part = part.strip()
                if "=" in part:
                    k, v = part.split("=", 1)
                    parsed[k.strip()] = v.strip()
            tables.setdefault(t, {"remark": "", "cols": {}})["cols"][c] = {
                "remark": remark.strip(), "enums": parsed}
    return tables


def ddl_columns() -> dict[str, list[tuple[str, list[str]]]]:
    """从 DDL 里取 {表名: [(列名, [CHECK 里的枚举值...]), ...]}。"""
    text = SCHEMA.read_text(encoding="utf-8")
    out: dict[str, list[tuple[str, list[str]]]] = {}
    for m in re.finditer(r"CREATE (?:VIRTUAL )?TABLE (\w+) ?\((.*?)\n\)", text, flags=re.S):
        table, body = m.group(1), m.group(2)
        cols = []
        for line in body.splitlines():
            cm = re.match(r"\s{2}(\w+)\s+\w", line)
            if not cm or cm.group(1) in ("PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "CONSTRAINT"):
                continue
            col = cm.group(1)
            enum = []
            em = re.search(r"CHECK \(" + col + r" IN \(([^)]*)\)\)", body, flags=re.S)
            if em:
                enum = re.findall(r"'([^']*)'", em.group(1))
            cols.append((col, enum))
        out[table] = cols
    return out


def problems() -> list[str]:
    comments = parse()
    ddl = ddl_columns()
    errs: list[str] = []
    for table, cols in ddl.items():
        if table not in comments:
            errs.append(f"{table}: 缺 @table")
            continue
        for col, enum in cols:
            info = comments[table]["cols"].get(col)
            if info is None:
                errs.append(f"{table}.{col}: 缺 @col")
                continue
            if enum:
                missing = [v for v in enum if v not in info["enums"]]
                if not info["enums"]:
                    errs.append(f"{table}.{col}: DDL 有枚举但注释没写「枚举:」")
                elif missing:
                    errs.append(f"{table}.{col}: 枚举缺释义 {missing}")
    return errs


def to_markdown() -> str:
    comments = parse()
    out = ["# schema 词典", "", "> 由 `tools/schema_comments.py --md` 从 schema.sql 的结构化注释生成。", ""]
    for table, info in comments.items():
        out.append(f"## `{table}`")
        if info["remark"]:
            out.append(info["remark"])
        out.append("")
        out.append("| 字段 | 说明 | 枚举 |")
        out.append("|---|---|---|")
        for col, ci in info["cols"].items():
            en = "、".join(f"`{k}`={v}" for k, v in ci["enums"].items())
            out.append(f"| `{col}` | {ci['remark']} | {en} |")
        out.append("")
    return "\n".join(out)


def main() -> int:
    if "--md" in sys.argv:
        print(to_markdown())
        return 0
    errs = problems()
    if errs:
        print(f"schema 注释缺口 {len(errs)} 处：", file=sys.stderr)
        for e in errs:
            print("  " + e, file=sys.stderr)
        return 1
    n = sum(len(v["cols"]) for v in parse().values())
    print(f"✅ schema 注释完整：{len(parse())} 张表 / {n} 个字段")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
