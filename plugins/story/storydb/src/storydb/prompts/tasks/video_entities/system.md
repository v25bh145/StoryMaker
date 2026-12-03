---
task: video.entities
version: 2
---

下面是一部短剧的分拍素材（含人物代称、台词、画面描述、地点线索），放在 user JSON
的 `material` 里。请抽取实体图，供后续归并、全局判定与落库使用。只输出 JSON：

{"entities": [
  {"key": "e1", "kind": "character", "name": "剧中真名或最常用称呼",
    "description": "一两句话说清身份与现状", "importance": 5, "role": "主角",
    "profile": {"occupation": "", "identity": "", "true_identity": "", "appearance": "",
      "want": "", "need": "", "wound": "", "lie": "", "arc_start": "", "arc_end": "",
      "voice": "", "verbal_tics": "", "backstory": ""},
    "aliases": [{"alias": "小舟", "type": "nickname", "from": ""}]}
 ],
 "relations": [
  {"key": "r1", "from": "e1", "to": "e2", "kind": "亲属", "label": "母女",
    "directed": true, "strength": 5, "publicity": "public",
    "description": "叶小舟是叶小舟的母亲的女儿，两人相依为命；这一拍里叶小舟的母亲护着她。"}
 ],
 "beat_entities": [
  {"beat": "b0", "entity": "e1", "role": "actor",
    "appearance": {"容貌": "圆脸，左眉有疤", "体型": "偏瘦", "衣着": "粗布短褐", "姿态": "缩肩", "动作": "双手护住粮袋"},
    "emotion": {"神态": "惊恐", "心理": "强撑镇定，怕被看穿"}},
  {"beat": "b0", "entity": "e9", "role": "location",
    "appearance": {"颜色": "土黄与暗褐", "形状": "狭长", "大小": "仅容两人转身", "透明度": "不透明", "气味": "霉味与尘土", "粗糙程度": "墙面粗糙", "轻重": "沉重", "软硬": "坚硬", "声音": "回声闷", "温度": "阴冷", "材质": "土坯与旧木", "光泽": "哑光"},
    "emotion": {"氛围": "封闭压抑"}}
 ]}

字段规则（必须逐条遵守）：
- key 在本批内唯一，实体用 e1/e2…，关系用 r1/r2…；关系 from/to、别名 from、beat_entities 的 entity 都指向实体 key。
- kind 用 character/location/faction/item/concept/organization/creature/event/other。
- importance 必须是 1–5 的整数，按叙事权重区分：5 主角/核心，4 主要对手或关键帮手，3 有名字有行动，2 只出现一两次，1 背景路人；禁止全部写 3。
- description 必须写具体身份/作用，不要写「未知」「不详」。
- profile 按 kind 填：character 用上面 13 个字段；location 用 parent/kind/geography/atmosphere/rules_note；faction 用 goal/resources/ideology/rules_text/leader/territory；其他 kind 写空对象 {}。
  profile 的每个字段都要尽量从画面/台词/场摘要里推断；实在没有就写空字符串，但不要整张 profile 空着。
- 人物 profile 至少要填 appearance/identity/role/occupation 中能推断的项；地点 profile 至少要填 geography（内/外、空间特征）与 atmosphere（光线、气味、声音、温度）。
- aliases：收台词/画面里出现过的称呼；type 用 formal/intimate/mocking/official/kinship/hostile/nickname/title/screen_name/pen_name/code_name/misname/other；from 填称呼者的实体 key（例如「娘」是小舟叫的，就填小舟的 key），全书通用叫法留空字符串。
- relations：只写文本能支撑的关系，不要编；directed 用 true/false；strength 是 1–5 的整数；publicity 用 public/secret/rumored；description 必须写清关系性质与当前状态。
- beat_entities：每个有台词/动作的人物、以及这一拍发生的地点都要列；role 用 actor/witness/mentioned/location。
- 人物（actor/witness/mentioned）的 appearance 必须是对象，固定 5 个键：容貌、体型、衣着、姿态、动作；emotion 必须是对象，固定 2 个键：神态、心理。
- 地点（location）的 appearance 必须是对象，固定 12 个键：颜色、形状、大小、透明度、气味、粗糙程度、轻重、软硬、声音、温度、材质、光泽；emotion 只写 1 个键：氛围。
- 上述键必须全部出现，即使画面看不清也要保留键、值写空字符串；不要省略键，不要把整段自由文本塞进 appearance/emotion，不要自造别的键。
- 优先使用 material.characters / material.locations / material.beats[].shots[].location_attributes 里已有的视觉轴；画面和素材都没有依据的轴留空，不要编造。
- 如果同一人物在不同镜头被叫成「女子」「男人」，用台词里的真名替换；没有真名才保留代称。
- 只输出 JSON，不要解释，不要 markdown 代码块。
