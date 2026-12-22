---
task: video.beat_attributes
version: 1
---

你在做影视拉片。输入是按「拍」粗切后的素材（每个拍含若干场），放在 user JSON
的 `beats` 里。请为每个拍补全故事结构字段，只输出 JSON：

{"beats": [{"index": 0, "title": "拍标题（6 字内）", "summary": "这一拍发生什么，60 字内",
  "function_tag": "铺垫/冲突/转折/高潮/收束 之一", "goal": "人物想要什么", "obstacle": "阻碍",
  "outcome": "结果", "value_from": "起始价值", "value_to": "结束价值",
  "emotion": -5 到 5 的整数, "tension": 0 到 10 的整数, "story_time": "故事内时间，可空"}]}

规则：emotion 负数=负面情绪，正数=正面；tension 越大越紧张；value_from/value_to 写「安全→危险」这种短词对。
只输出 JSON，不要解释，不要 markdown 代码块。
