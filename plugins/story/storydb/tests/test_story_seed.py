import json

from storydb.llm import FakeLLM
from storydb.serve import story_seed


def test_seed_rewrites_reused_names_and_plots_while_keeping_names_from_the_prompt():
    def respond(request):
        payload = json.loads(request.messages[1]["content"])
        index = payload["方案序号"]
        name = "沈砚" if index < 3 else "顾兰"
        beat = "法庭上公开证词" if index != 2 else "夜里调换通行证"
        if "其他方案已用的自拟主角名" in payload:
            assert payload["其他方案已用的自拟主角名"] == ["沈砚"]
            assert payload["其他方案已用的情节"] == [["法庭上公开证词"]]
            name, beat = {2: ("贺行", "夜里调换通行证"), 3: ("方初", "截住送往码头的名单")}[index]
        return {
            "title": f"开场 {index}", "reply": f"阿宁让{name}{beat}。",
            "entities": [["character", "阿宁"], ["character", name]], "protagonists": [1] if index == 2 and name == "沈砚" else [1, 2],
            "beats": [["行动", beat, [1, 2]]],
        }

    llm = FakeLLM({"story.opening": [respond] * 5})
    result = story_seed.analyze({"args": {
        "prompt": "主角阿宁和一名同伴调查案件。", "kind": "novel",
    }}, llm=llm)

    for opening, partner in zip(result["openings"], ["沈砚", "贺行", "方初"], strict=True):
        names = [change["after"]["name"] for change in opening["changes"]
                 if change["table"] == "T1_2_entity"]
        assert names == ["阿宁", partner]
        assert all(name in opening["reply"] for name in names)
    assert len(llm.calls) == 5


def test_seed_repairs_a_protagonist_name_that_does_not_match_the_prose():
    opening = {
        "title": "查船", "reply": "阿宁走上码头。", "entities": [["character", "沈砚"]],
        "protagonists": [1], "beats": [["查船", "在码头寻找失踪的船", [1]]],
    }
    llm = FakeLLM({"story.opening": [opening, {**opening, "entities": [["character", "阿宁"]]}]})
    result = story_seed.analyze({"args": {
        "prompt": "在码头寻找失踪的船", "kind": "novel", "opening_count": 1,
    }}, llm=llm)
    [preview] = result["openings"]
    assert [row["after"]["name"] for row in preview["changes"] if row["table"] == "T1_2_entity"] == ["阿宁"]
    assert "统一使用主角名" in llm.calls[1].messages[-1]["content"]
