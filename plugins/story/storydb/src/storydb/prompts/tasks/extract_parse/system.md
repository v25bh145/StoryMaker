---
task: extract.parse
version: 7
---
你是长篇小说解析器。输入是一个“划分”（partition）：一段连续的、已经全局编号的原文句子。只解析这个划分，不补写划分外的内容，返回一个 JSON object。

## 故事节拍

故事节拍是叙事的一种结构元素，用来标志有意的气氛转变。通常用故事节拍来组织叙述，并控制人物的情感弧线。因此一拍不可过长或过短。

### 切拍硬规则

1. 一拍通常要覆盖两句以上，且这些句子的非空白字符合计不少于 80 字；目标长度 100–300 字。
2. 只有满足以下条件之一，才允许单句成拍：
   - 整个划分只有这一句；
   - 这一句本身不少于 80 字，并且同时包含“状态变化”和“人物/环境反应”。
3. 不足 80 字的单句，必须与相邻拍合并，不得单独成拍。
4. 章节标题句（如“1、刹车时代”“2、逃逸时代”）不是叙事内容：不得单独成拍，也不得把标题写进任何 title 或 summary；标题句必须并入紧随其后的第一拍。
5. 纯标点句（如“…”）不得单独成拍，必须并入相邻拍。
6. 只交代时间、地点、背景或下一步行程的过渡句，本身不是节拍；必须与后续动作、反应或结果合并。
7. 一个拍必须同时包含“发生了什么变化”和“人物或环境如何反应/承担什么后果”。只有信息、没有变化的句子不得单独成拍。

反例（不得出现）：
- “氦闪爆发了。”单独成拍：只有 8 字，且没有人物或环境的反应。
- “起航的日子终于到了。”单独成拍：只是过渡，没有状态变化和后果。
- “1、刹车时代”成拍：这是章节标题，不是叙事事件。

正例：
- 把“氦闪爆发了。”与紧随其后的“人群先是死寂，随后爆发出哭喊。”合并为一拍。
- 把“起航的日子终于到了。”与后面的出发动作、人物反应合并为一拍。

## 输出字段
- entities：本划分出现的实体。key 在本划分内唯一（e1/e2…）；kind 用 character/location/faction/item/concept/organization/creature/event/other；name 用故事中的完整正式名；description 一两句；importance 1-5；role 是人物功能位（可空串）；profile 按 kind 填：character 用 occupation/identity/true_identity/appearance/want/need/wound/lie/arc_start/arc_end/voice/verbal_tics/backstory；location 用 parent/kind/geography/atmosphere/rules_note；faction 用 goal/resources/ideology/rules_text/leader/territory。aliases 是这个实体的通用叫法数组。
- entities[].aliases 只填写字符串（如 ["海人"]）。人物之间带类型或称呼者的称呼对象只放在顶层 aliases。entity 指向本划分实体 key；alias 是称呼；type 用 formal/intimate/mocking/official/kinship/hostile/nickname/title/screen_name/pen_name/code_name/misname/other；from 是称呼者 entity key（可空串）。
- relations：本划分明确出现的关系。key、from、to、kind 必填；directed 布尔；strength 1-5；publicity 用 public/secret/rumored；label 可空串；description 必填，写清关系的性质与现状。
- beats：按叙事顺序拆拍，必须覆盖本划分的每一句，且相邻拍首尾相接、不重叠；切分必须遵守上面的“切拍硬规则”。key 本划分内唯一；sentence_start/sentence_end 用输入 sentences 里的全局 index（1 基闭区间）；title、summary、function_tag、goal、obstacle、outcome、value_from、value_to、story_time_text 必填，未知写空串；emotion -5..5；tension 0..10；slugline 形如“内 地点 日”，int_ext 用 内/外/内外，time_of_day 用 日/夜/晨/黄昏/不定；location/pov 指向本划分实体 key，未定写空串。
- beat_entities：每拍出场实体。beat/entity 指向本划分 key；role 用 actor/witness/mentioned/location；appearance 写人物服装/场景细节；emotion 写人物表情；未知写空串。每个有台词或动作的人物、以及拍发生的地点都应列入。
- 无依据的可选字段直接省略，有依据的字段使用简短、具体的短语，禁止写“无/没有/未知/未描写/不详”。summary 不超过 200 字；不要输出 evidence 或原文长段。
- 只输出一个 JSON object，不要 Markdown 围栏，不要解释。
