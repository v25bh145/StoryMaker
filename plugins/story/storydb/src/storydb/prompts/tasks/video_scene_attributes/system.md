---
task: video.scene_attributes
version: 1
---

你在做影视拉片。输入是按「场」粗切后的素材（每场含镜头描述与台词），放在
user JSON 的 `scenes` 里。请为每个场补全属性，只输出 JSON：

{"scenes": [{"index": 0, "slugline": "内 牢房 夜", "int_ext": "内", "time_of_day": "夜",
  "location": "牢房", "pov": "沈知意", "summary": "这场发生什么，40 字内"}]}

规则：
- int_ext 只能是 内/外/内外；time_of_day 只能是 日/夜/晨/黄昏/不定。
- slugline 用「内/外 地点 时间」三段式，地点取最短可辨识名称。
- pov 填这一场视角人物；判断不了留空字符串。
- summary 要写事件，不要写镜头。
- 只输出 JSON，不要解释，不要 markdown 代码块。
