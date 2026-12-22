"""Read-only preprocessing for the context picker."""
from ..db.database import open_db
from ..extract.runner import TaskRunner
from ..llm import require_llm
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import graph, memory, observe


def select(job, *, llm):
    args = job["args"]
    options = args.get("memory") or {}
    observe.emit_phase("读取候选节点", done=0, total=2)
    with open_db(job["dbPath"], readonly=True) as db:
        context = memory.build(db, {**args, "memory": {**options, "bodies": False}})
        visible = {e["key"]: e for e in context["entries"]}
        if context["scope"]["view"] == "objective":
            candidates = {n["id"]: [n["label"], n["attrs"]] for n in graph.graph_payload(db)["nodes"]}
        else:
            candidates = {key: [e["label"], e["details"]] for key, e in visible.items()}
        for key in options.get("exclude", []):
            candidates.pop(key, None)
        pinned = [key for key in options.get("pins", []) if key in candidates]
        for key in pinned:
            candidates[key] = [visible[key]["label"], visible[key]["details"]]
    writing = args.get("writing") or {}
    payload = {
        "用户要求": args.get("prompt") or args.get("summary"),
        "本次故事记忆": {"scope": context["scope"]},
        "已固定": pinned,
        "候选节点": [[key, *fields] for key, fields in candidates.items()],
    }
    if writing:
        payload["章节"] = {k: v for k, v in writing.items() if k in ("episode", "selection", "current", "blocks")}
    elif args.get("draft") and context["scope"]["view"] == "objective":
        payload["章节"] = memory.draft_context(args["draft"])
    if args.get("fields"):
        payload["正在编辑的拍"] = args["fields"]
    if not candidates:
        return {"keys": []}
    observe.emit_phase("由llm预处理选择上下文", done=1, total=2)
    result = TaskRunner(require_llm(llm), PromptRegistry(), BuildOptions()).run("story.context", payload)
    return {"keys": list(dict.fromkeys(k for k in result["keys"] if k in candidates))}
