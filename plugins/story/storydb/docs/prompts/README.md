# 短剧编排 / 单集剧本 prompt 用法

这两个文件是 `arrange()` 和 `render()` 的 **prompt 参数**，不是系统提示词。系统提示词在
`src/storydb/prompts/tasks/` 里，已经包含分集、场景、镜头、单集渲染的 JSON 契约。

| 文件 | 传给 | 作用 |
|---|---|---|
| `short-drama-arrange.md` | `arrange(db, prompt, ...)` | 竖屏女频短剧的创作 brief：集数、时长、钩子、反转、分集结构、连贯性、镜头语言 |
| `short-drama-render.md` | `render(db, [draft_id], prompt, out_dir, ...)` | 单集剧本的写作 brief：剧本体、钩子/反转/卡点、台词密度、禁止分镜表 |

## 1. 替换变量

`short-drama-arrange.md`：

- `{{EPISODE_COUNT}}`：总集数。没有指定就填 `30`。

`short-drama-render.md`：

- `{{EPISODE_NO}}`、`{{DURATION_SEC}}`
- `{{TARGET_WORDS}}`：总字数（含动作行）。有 shot 时按每镜 25–40 字估（60 镜约 1500–2400）；无 shot 的纯文本模式按 2/3/4 分钟分别填 `700–900` / `900–1200` / `1200–1500`。

## 2. 编排（视频模式，含 shot）

```python
from pathlib import Path
from storydb import ArrangeOptions, arrange

N = 30
prompt = Path("docs/prompts/short-drama-arrange.md").read_text(encoding="utf-8")
prompt = prompt.replace("{{EPISODE_COUNT}}", str(N))

result = arrange(
    "speed.db",
    prompt,
    options=ArrangeOptions(
        mode="video",          # text=只到 scene；video=再生成 T3_4_shot
        episode_count=N,       # 强制集数；plan 少于/多于 N 会触发修复
        shot_batch_scenes=4,   # 每次 arrange.shot 最多 4 场，避免单次输出过长
        report_path="out/arrange-report.json",
    ),
)
print(result.draft_id, result.episode_count, result.scene_count, result.shot_count)
```

- `mode="video"` 会强制 `form=script`，要求每集 120–240 秒，并生成 `T3_4_shot`；`T3_1_episode.reversal` 会落库，render 的 episode payload 直接可读。
- `mode="text"` 保持原行为：只写 draft/episode/scene/scene_beat，不生成镜头。
- `report_path` 的 JSON 里有每集的 hook/reversal/cliffhanger、每场 summary/continuity_notes、每个镜头的时长/景别/机位，适合先审编排再渲染。
- 打开旧版库进行写操作前，先备份并用 `migrate_db` 升到当前 schema。迁移会保留已有的 `T3_4_shot` 记录。

## 3. 渲染单集（一集一个 md）

```python
from pathlib import Path
from storydb import RenderOptions, render

N = 1
duration = 180
prompt = Path("docs/prompts/short-drama-render.md").read_text(encoding="utf-8")
prompt = (
    prompt.replace("{{EPISODE_NO}}", str(N))
    .replace("{{DURATION_SEC}}", str(duration))
    .replace("{{TARGET_WORDS}}", "1500–2200")
)

render(
    "speed.db",
    [result.draft_id],
    prompt,
    "out",
    options=RenderOptions(
        episode_nos=(N,),        # 只渲染第 N 集；None=全量
        include_storyboard=True, # 正文后追加 ## 分镜表
        overwrite=True,          # 目标 ep-XX.md 已存在时重跑
        seam_check=False,        # 单集没有上一集正文时跳过接缝检查
    ),
)
```

输出：`out/draft-0002/ep-01.md`，内容是：

```markdown
# 第1集 标题

## 第1场 内 房间 夜
[1-1]
△ 张三推门进来。
张三：你早就知道？

[1-2]
……

---

## 分镜表
| 场次 | 镜号 | 时长 | 景别 | 角度 | 运镜 | 画面 | 备注 |
...
```

- 正文必须按 `[场-镜]` 逐镜写，标号与分镜表的“场次/镜号”一一对应；系统会校验缺号、多号、乱序，不通过会自动重试。
- `beat_entities` 的人物/地点 `appearance`、`emotion` 会自动注入 render payload；prompt 要求把它们化进动作、表情、服装、道具、环境、光线，不要逐条罗列。
- `render.episode` v4 进一步要求按维度补全：人物写容貌/体型/衣着/姿态/动作/神态/心理（心理必须外化），地点写颜色/形状/大小/透明度/气味/粗糙/轻重/软硬/声音/温度/材质/光泽/氛围；以 T1 档案为底、T2_2 为该拍状态，矛盾时择一延续、缺失时补具体可拍细节，并保持服装/伤势/道具/光线跨场连续。

- 单集渲染允许目标目录已存在；只删/写目标集，不碰其他集。
- `manifest.json` 会合并已渲染集；`complete` 表示是否全量。
- 先渲染第 1 集，再渲染第 2 集时，第 2 集会从 manifest 读第 1 集 summary，并从 `ep-01.md` 读末尾 800 字做 `previous_tail`。
- 分镜表由系统从 `T3_4_shot` 生成，**不要让模型写**；`short-drama-render.md` 已明确禁止。

## 4. 推荐流程

1. 先跑 `arrange(mode="video", episode_count=3)` 做 3 集试点，看 report 的 hook/reversal/cliffhanger、每集时长、镜头数。
2. 确认分集和钩子后，再跑 `render(..., episode_nos=(1,))` 看第 1 集剧本 + 分镜表。
3. 第 1 集确认后，再放大到 30 集编排和逐集渲染。

## 5. 调试

- 只想验证结构、不调用真实模型：用 `FakeLLM`，参考 `tests/test_arrange_video.py`、`tests/test_render_single.py`。
- 镜头数/时长不对：先看 `arrange` report 里每场的 `duration_sec` 和 `shots` 总时长；代码会把每场镜头时长精确拟合到 `duration_sec × 1000`。
- 生成失败：`TaskRunner` 会按 `max_repair_attempts` 自动带错误重试；把 `arrange`/`render` 的 `options.max_repair_attempts` 调大，或把 report/异常里的错误行贴回 prompt。
