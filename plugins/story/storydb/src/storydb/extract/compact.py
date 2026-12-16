"""Compact wire formats. Expand before schema validation and journal persistence."""
import json
from typing import Any

PARSE_PROMPT = """按输入行首全局句号分析原文。只输出紧凑JSON对象，以下三组均为二维数组，每行严格按列顺序，示例为格式，禁止照抄。
entities 每个重要人物、地点、物品、组织或概念一次：[key,kind,name,重要性1至5,20字内描述,角色,profile对象,别称数组]，可省尾部空列。kind用character/location/item/faction/organization/event/concept/creature/other。例 ["e1","character","陈青",5,"到港寻找亲人","主角",{"occupation":"记者"},["阿青"]]
relations 仅有明确依据的关系：[key,from,to,kind,strength,description]，例 ["r1","e1","e3","父女",5,"陈青称他为父亲"]。
beats 按实质变化和后果切拍，每拍约500至800字，关键转折可单列。首尾相接完整覆盖输入句号，未知用空串。每行18列，最后一列是出场实体key数组，场地和视角自动关联。目标、阻碍、结果等用短语。
[key,sentence_start,sentence_end,title,50字内summary,slugline,location,pov,story_time_text,goal,obstacle,outcome,emotion,tension,function_tag,value_from,value_to,cast]
例 ["b1",1,15,"登船","陈青冒雾登船寻找失踪的父亲","外 码头 夜","e2","e1","当夜","找人","海雾","上船",-1,5,"行动","迟疑","坚定",["e1","e3"]]
emotion为-5至5整数，tension为0至10整数。仅输出上述三组，无内容用空数组。"""

SHOT_PROMPT = """依据带编号拼图和对应台词逐镜分析，仅返回紧凑JSON对象。shots每行固定五列：[id,画面短句,镜头参数,地点,人物]。
示例 {"shots":[[7,"女子推门","近景平定","客厅|内|夜|昏暗",["红衣女子|红外套|焦急"]]]}
画面限15字，字幕卡或广告用空串。镜头参数依次为景别(特写/近景/中景/远景)、角度(平/俯/仰)、运镜(定/拉/推)，可在后面用|分隔补充机位、对焦和特效。地点按名称|内外|时段|外观，人物列表中每项为称呼|外观|情绪，保持称呼一致，未知留空，无人用[]。每个输入编号恰好一行。"""

VIDEO_ENTITIES_PROMPT = """结合 material 每拍的摘要、台词和人物地点线索输出紧凑 JSON，各字段为数组，每行按下列顺序写数组，可省略尾部可选列。
entities: [key如e1,kind,name,importance整数1到5,description,role,profile对象,aliases字符串数组]。kind用character/location/item/faction/organization/event/concept/creature/other。同一人物优先用台词真名，保留别称。每个主要实体只写一次，描述限20字。外观和场地特征由系统补齐，profile仅补充有证据的身份职业。
relations: [key,from,to,kind,strength整数1到5,description]，只写有依据的关系。
beat_entities: [beat,entity,role]。characters 中的人物与 locations 中的场所由系统自动关联，只补充遗漏或角色变化，role用actor/witness/mentioned/location。beat用输入的拍key，entity及关系两端用实体key。无内容返回空数组，不要解释。"""


_FIELDS = {
    "entities": "key kind name importance description role profile aliases",
    "relations": "key from to kind strength description",
    "aliases": "entity alias type from",
    "beats": ("key sentence_start sentence_end title summary slugline location pov story_time_text "
              "goal obstacle outcome emotion tension function_tag value_from value_to"),
    "beat_entities": "beat entity role appearance emotion",
}


def expand_parse(data: Any, *, text=False):
    if not isinstance(data, dict):
        return data
    places = set()
    for name, columns in _FIELDS.items():
        rows = data.get(name)
        if not isinstance(rows, list):
            continue
        for i, row in enumerate(rows):
            if isinstance(row, list):
                if text and name == "beats" and len(row) >= 7 and isinstance(row[-1], list):
                    # A missing location or POV shifts every following column.
                    # Anchor both ends on the cast array and the two ratings.
                    core, cast = row[:-1], row[-1]
                    if len(core) in (15, 16) and all(type(x) is int for x in core[-5:-3]):
                        ids = core[6:-9]
                        location = next((x for x in ids if isinstance(x, str) and x in places), "")
                        pov = next((x for x in ids if x and x != location), "")
                        core = [*core[:6], location, pov, *core[-9:]]
                    row = core[:17] + [None] * (17 - len(core)) + [cast]
                record = {k: v for k, v in zip(columns.split(), row) if v is not None}
                if name == "beats":
                    words = str(record.get("slugline", "")).split()
                    if len(words) >= 2:
                        record.update(int_ext=words[0], time_of_day=words[-1])
                if text and name == "beats" and len(row) > 17:
                    record["cast"] = row[17]
                rows[i] = record
            if name == "entities" and isinstance(rows[i], dict) and rows[i].get("kind") == "location":
                places.add(str(rows[i].get("key")))
    if text:
        _normalize_text(data)
    return data


def _normalize_text(data):
    # Some providers stringify nested JSON or emit the object form on repair.
    def records(name):
        rows = data.get(name)
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    for name, fields in _FIELDS.items():
        for row in records(name):
            for field in fields.split():
                value = row.get(field)
                if value is None:
                    row.pop(field, None)
                elif field in {"importance", "strength", "sentence_start", "sentence_end", "tension"} or (
                        name == "beats" and field == "emotion"):
                    if isinstance(value, str) and value.removeprefix("-").isdecimal():
                        row[field] = int(value)
                elif type(value) in (int, float) and field not in ("from", "profile", "aliases"):
                    row[field] = str(value)
    for relation in records("relations"):
        for alt, field in (("relation", "kind"), ("关系", "kind"), ("依据", "description"), ("简短依据", "description")):
            if alt in relation:
                relation.setdefault(field, relation.pop(alt))
    for entity in records("entities"):
        if isinstance(entity.get("profile"), list) and "aliases" not in entity:
            entity["aliases"] = entity.pop("profile")
        if entity.get("profile") == []:
            entity["profile"] = {}
        for field, expected in (("profile", dict), ("aliases", list)):
            value = entity.get(field)
            if isinstance(value, str) and value:
                try:
                    parsed = json.loads(value)
                except ValueError:
                    if field == "aliases":
                        entity[field] = [value]
                    continue
                if isinstance(parsed, expected):
                    entity[field] = parsed
    for alias in records("aliases"):
        if isinstance(alias.get("from"), int):  # sentence numbers cannot identify speakers
            alias.pop("from")
    links = data.setdefault("beat_entities", [])
    if not isinstance(links, list):
        return
    linked = {(str(r.get("beat")), str(r.get("entity"))) for r in records("beat_entities")}
    for beat in records("beats"):
        for alt, field in (("句首编号", "sentence_start"), ("句末编号", "sentence_end")):
            if alt in beat:
                beat.setdefault(field, beat.pop(alt))
            if isinstance(beat.get(field), str) and beat[field].isdecimal():
                beat[field] = int(beat[field])
        for field in ("emotion", "tension"):
            if not isinstance(beat.get(field), int):
                beat.pop(field, None)
        cast = beat.pop("cast", [])
        people = cast if isinstance(cast, list) else []
        for key in [beat.get("location"), beat.get("pov"), *people]:
            pair = (str(beat.get("key")), str(key))
            if isinstance(key, str) and key and pair not in linked:
                links.append({"beat": pair[0], "entity": key,
                              "role": "location" if key == beat.get("location") else "actor"})
                linked.add(pair)


def expand_video(data):
    result = expand_parse(data)
    if isinstance(result, dict) and isinstance(result.get("beat_entities"), list):
        for row in result["beat_entities"]:
            if isinstance(row, dict):
                row.setdefault("appearance", {})
                row.setdefault("emotion", {})
    return result


def judgment_input(task, payload):
    """A window needs only the cast it mentions. Keep full keys for validation."""
    beats = payload["beats"]
    fields = ["key", "summary"]
    if task == "judge.timeline":
        fields += ["chapter", "story_time"]
    if task in ("judge.facts", "judge.relation_alias", "judge.plotlines", "judge.cast", "judge.causality"):
        fields.append("cast")
    rows = []
    for beat in beats:
        cast = [c["entity"] if "entities" in payload else c["entity"] + "=" + c["name"] for c in beat["cast"]]
        rows.append([cast if k == "cast" else beat[k] for k in fields])
    result = {**payload, "拍列": fields, "beats": rows}
    for key, columns in (("entities", ["key", "kind", "name"]), ("relations", ["key", "from", "to", "kind"]),
                         ("aliases", ["key", "entity", "alias"])):
        if key in result:
            result[key + "列"] = columns
            result[key] = [[row[k] for k in columns] for row in payload[key]]
    return result

# Order matches the corresponding task prompts. Keep object replies valid too,
# including previously normalized entries read from a checkpoint.
_JUDGMENT_COLUMNS = {
    "facts": "key statement kind truth about reveal_beat importance description",
    "knowledge": "fact entity state since_beat learned_from description",
    "world_rules": "key kind name statement description cost limits exceptions enforcement",
    "beat_edges": "from to kind description",
    "state_changes": "entity beat field old new cause",
    "timelines": "key name kind description",
    "beats": "beat timeline story_time_text story_time_order",
    "plotlines": "key name kind description",
    "beat_plotlines": "beat plotline description",
    "themes": "key name statement description motif",
    "foreshadows": "key subject kind importance payoff_expectation description",
    "foreshadow_events": "foreshadow beat status description",
    "relation_events": "relation beat status publicity description",
    "alias_events": "alias beat status description",
}


def expand_judgment(data):
    if not isinstance(data, dict):
        return data
    for name, columns in _JUDGMENT_COLUMNS.items():
        rows = data.get(name)
        if not isinstance(rows, list):
            continue
        for i, row in enumerate(rows):
            if isinstance(row, list):
                if name == "knowledge" and len(row) >= 6 and row[3] in ("knows", "suspects", "unaware", "misled"):
                    # A provider may prepend an independent knowledge key.
                    row = row[1:]
                row = {key: value for key, value in zip(columns.split(), row) if value is not None}
                rows[i] = row
            if not isinstance(row, dict):
                continue
            for key in columns.split():
                value = row.get(key)
                if value is None:
                    row.pop(key, None)
                elif key in ("importance", "story_time_order"):
                    if isinstance(value, str) and value.isdecimal():
                        row[key] = int(value)
                elif key == "truth":
                    if str(value).lower() in ("true", "false"):
                        row[key] = str(value).lower() == "true"
                elif type(value) in (int, float):
                    row[key] = str(value)
    return data


def judgment_instructions(schema):
    properties = [key for part in schema.get("allOf", [schema]) for key in part.get("properties", {})]
    specs = [f"{key}:[{_JUDGMENT_COLUMNS[key].replace(' ', ',')}]" for key in properties if key in _JUDGMENT_COLUMNS]
    if not specs:
        return ""
    if "knowledge" in properties:
        specs.append('knowledge首列为已有事实key，没有独立编号，例如["f1","p2:e1","knows","p2:b1","亲眼目睹"]')
    return ("\n为节省篇幅，以下字段务必用二维数组，每行顺序为（列间用逗号）："
            + "；".join(specs) + "。无内容用空数组。描述限20字，只列确实影响情节的事件，避免复述摘要。")
