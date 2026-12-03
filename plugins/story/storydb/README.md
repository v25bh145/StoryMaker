# StoryDB · 故事数据库工具集

StoryDB 是 StoryMaker 用来整理故事的组件。它可以把小说、剧本或视频里的角色、地点和情节存进一个故事库。你可以打开这个库查看故事、尝试不同的章节安排，再按需要生成正文。

## 在 StoryMaker 中使用

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 整理已有小说或剧本 | 新建故事库 → 导入文本，选择 TXT、Markdown 或 EPUB 文件 |
| 整理视频素材 | 新建故事库 → 导入视频。先在「设置 → 系统 → 故事设置」配置文本模型和视觉模型 |
| 把故事重新分章或分集 | 在故事库的「任务」页选择编排，填写你希望采用的结构 |
| 根据编排生成正文 | 在「任务」页选择渲染，挑选草稿和保存目录 |
| 用已有故事的框架创作 | 保存一份故事模板，再用「从模板创建」新建一个故事库 |

任务发起后，故事页面会显示排队、运行、完成、失败或取消状态。运行时会说明正在做什么，例如「提取关键情节」或「保存章节编排」。可以计数的步骤会显示进度，例如已处理多少章节。进度条按当前步骤计算，切换步骤时会重新计数。

点击「在任务管理中查看」可打开对应任务，查看输出位置、失败原因或日志。需要中途停止时，可在任务管理中取消。故事库以 `.db` 文件保存，可单独复制备份。

## Python 与服务接口

使用 Python 运行后台任务时，可给 `JobManager(state_dir, on_progress=callback)` 提供回调。任务排队、开始、切换步骤、更新进度、开始取消或结束时，回调会收到包含 `jobId`、`state`、`phase`、`activity` 和 `progress` 的字典。回调在任务线程内执行，适合快速转发给界面。通过 HTTP 使用 StoryDB 时，`GET /api/events?jobId=…` 推送同样的更新，任务详情接口返回最新状态。

## 九个函数（八个工具入口）

```text
完整故事 ──build_story──▶ 原型层 T0/T1/T2 + 编排层 T3（忠实映射）
完整故事 ──build_prototype──▶ 原型层 T0/T1/T2
完整视频 ──build_video_story──▶ 原型层 + 镜头/场/拍编排（复用文本 refine）
已有视频库 + 新一集 ──video_add_episode──▶ 新集解析后并入原库（实体/时间线/别名/关系/事实/伏笔等）
原型层 + prompt ──arrange──▶ 追加一份 T3 draft（全局分集 + 逐场贪心）
原型层 + T3 + prompt ──render──▶ 每集一个 .md + manifest + 回写字数
原型层 ──abstract_template──▶ 模板 DB（同 schema，抽象内容，10–20 拍）
模板 DB + prompt ──instantiate_template──▶ 新原型 DB（T0/T1/T2 全量：档案、称呼、关系、事实、认知、状态、伏笔事件；拍工艺字段、importance 1–5 分层（主角 5）、learned_from、逐事件伏笔意义、关系公开度均补齐）
```

- **原型层**：T0 工程层、T1 圣经层、T2 结构层——故事是什么。
- **编排层**：T3 改编层——怎么讲、分几集、每集几场。
- 一个故事一个 `.db`；同一原型可以有多份 draft。
- 当前 schema 为 v25。模板与原型使用同一 schema，以 `T0_1_meta.kind=template` 标识。可用 `storydb.db.migrate.migrate_db` 将 v13–v24 的库迁移到当前版本。

## 安装

```bash
python -m venv .venv
. .venv/bin/activate
pip install -e .
```

需要 Python 3.11+。核心依赖只有 `jsonschema`。

从本目录运行 `pip install -e '.[serve,video,dev]'` 和 `python -m pytest` 可执行完整测试。测试数据在临时目录生成，模型调用使用替身或本地测试服务。

## 快速开始

```python
from storydb import (
    ArrangeOptions,
    DeepSeekLLM,
    arrange,
    build_prototype,
    build_story,
    build_video_prototype,
    build_video_story,
    video_add_episode,
    render,
    abstract_template,
    instantiate_template,
)

from storydb.video import GLMClient

llm = DeepSeekLLM(base_url="https://example.com/v1", model="text-model", api_key="<your-llm-key>")
vlm = GLMClient(base_url="https://example.com/v1", model="vision-model", api_key="<your-vlm-key>")

# 1. 完整故事 → 原型 + 忠实编排
build_story("novel.txt", "story.db", llm=llm)

# 2. 只要原型层
build_prototype("novel.epub", "prototype.db", llm=llm)

# 3. 视频 → 原型 + 镜头/场/拍（P0–P9）
build_video_story("episode.mp4", "episode.db", llm=llm, vlm=vlm)
# 只要原型层：
build_video_prototype("episode.mp4", "episode.prototype.db", llm=llm, vlm=vlm)

# 3b. 已有库追加一集：完整解析新视频，再把实体/时间线/别名/关系/事实/伏笔等并入
result = video_add_episode("episode-02.mp4", "episode.db", draft_id=1, llm=llm, vlm=vlm)

# 4. 原型 + prompt → 追加一份编排
result = arrange(
    "prototype.db", "改成 12 集竖屏短剧，保留三条主线",
    llm=llm, options=ArrangeOptions(mode="video", form="script", episode_count=12),
)
print(result.draft_id, result.report_path)

# 5. 编排 + prompt → 每集一个 markdown
render(
    "prototype.db",
    [result.draft_id],
    "写成克制、冷硬的短剧对白，不要旁白",
    "out/",
    llm=llm,
)

# 6. 原型 ⇄ 模板 / 实例
abstract_template("story.db", "template.db", llm=llm)
instantiate_template("template.db", "new-story.db", "按你的要求改编：时代、主角职业、基调等", llm=llm)
```

九个函数都支持依赖注入，便于测试与接别的模型：

```python
from storydb import FakeLLM, PromptRegistry

build_story("novel.txt", "story.db", llm=FakeLLM({...}), prompts=PromptRegistry())
```

### 视频直入

`build_video_story` 从视频一次生成 T0/T1/T2/T3：

```text
P0 探测 → P1 台词（字幕/OCR/ASR）→ P2 切镜 → P3 关键帧
→ P4 单镜视觉 → P5 聚场 → P6 聚拍 → P7 实体图
→ R2b 实体归并 → R2c 同名去重 → R3 地点解析
→ R5A–R5G 全局判定 → R6.1 分卷分集 → persist
→ 写 T3_4_shot / T3_3_scene_beat
```

- 复用了文本链路的 `R2b/R2c/R3/R5A–R5G/R6.1` 与 `persist()`，不再手写 T1/T2 的 SQL；
实体图 payload 与 `extract.parse` 同构，按拍分批后加 `p{batch}:` 前缀。
- v22 起删除 `T3_3_shot_beat`，统一用 `T3_3_scene_beat` 表达“场→拍”；一条拍可以进多场，
所以该表只保留 `scene_id/draft_id/beat_id` 映射，不再有“一拍一场”的唯一约束。
- `arrange`、`render` 和审阅使用 `T3_3_scene_beat`。场景出场实体从该表与 `T2_2_beat_entity` 联查。
- `T3_4_shot` 不再有 `keyframe_path`；关键帧只作为 P4 的中间产物，不写库。

命令行：

```bash
# 构建（--work-dir 复用 P1–P7 与 LLM 缓存；--skip-vlm/--skip-ocr/--no-llm 用于调试）
PYTHONPATH=src python scripts/build_video.py episode.mp4 --db episode.db --work-dir tmp/episode

# 20 项验收（v22 起 check 16 改为“scene_beat 存在”，check 19 检查 timeline.ordinal 唯一，check 20 检查 beat_entity 轴标签）
PYTHONPATH=src python scripts/audit_db.py episode.db
```

字段填充口径与 `build_text_story` 一致：`persist()` 写全部 T1/T2 字段；视频自己的实体/场/拍
prompt 补齐 `importance`、alias 的 `type/from`、三张 profile、关系的
`directed/strength/description`、地点 appearance、`scene.story_time_text`、draft 三字段。
`scripts/audit_db.py` 会逐项报告空值，而不是只看建表成功。

### 日志与划分

`BuildOptions` 有这些日志/划分/缓存字段：

```python
from storydb import BuildOptions, build_story

build_story(
    "novel.epub",
    "novel_3.db",
    options=BuildOptions(
        overwrite=True,
        log_level=0,          # 0 全部 / 1 warning+error / 2 error / 3 静默
        partition_chars=2000, # 显式按 2000 字划分；None 则按上下文预算
        min_beat_chars=50,    # 解析后把不足 50 字的拍并入相邻拍；0 关闭
    ),
)
```

也可以用环境变量 `STORYDB_LOG_LEVEL=0` 设置默认等级；显式 `log_level` 优先。

### LLM 调用日志与增量重测

给 `BuildOptions.work_dir` 一个目录，`build_story` 会把每次 LLM 调用写进去：

```text
tmp/cache/novel/
  manifest.json                 # calls / success / failure / cache 统计
  result.json                   # 本次构建的 counts、usage、prompt_versions
  calls/<task>/<scope>/<fingerprint>/
    meta.json
    request.json                # prompt 版本、messages、模型配置
    attempts/01.json            # 原始响应或错误（失败也能看到）
    parsed.json                 # 成功解析结果，下一次直接复用
```

```python
build_story(
    "novel.epub",
    "novel.db",
    options=BuildOptions(
        overwrite=True,
        work_dir="tmp/cache/novel",
        reuse_cache=True,          # 默认；相同输入/prompt/模型配置直接命中
        retest_task="extract.parse",
        retest_scope="extract.parse partition=3 chapter=3",  # 可选，只重跑一个窗口
    ),
)
```

指纹由 `task + prompt hash + messages + 模型配置 + 修复轮数` 决定，不包含 scope；
上游输出变化会让下游 payload 变化，下游缓存自然失效。缓存命中不会增加
`usage.calls`，`BuildResult.cache_hits/cache_misses` 会报告命中情况。

## 审阅与迁移

schema v25 的唯一内置 SQLite 视图是 `v_review_queue`。视图聚合数据缺项、因果顺序、
揭示拍、伏笔状态和镜头问题。服务端直接查询故事表计算概览、拍和关系投影。
v24 数据库通过 `storydb.db.migrate.migrate_db(path)` 或服务迁移接口原位升级视图，
保留业务表、索引及行。建议在迁移前备份数据库。更早版本继续走原有迁移链。

- `POST /api/projects/{projectId}/memory` 预览指定叙事位置与视角的故事记忆。生成和摘要作业以同一逻辑组装记忆。
- `story_generate` 生成包含删除的变更方案。删除影响在临时事务预演，确认应用前会重新校验数据库修订。无有效操作时返回空预览。
- `story_seed` 生成三个开场，确认其中一个方案时创建数据库，并写入首场、拍和出场角色。
- `continuity` 以只读快照运行规则和模型检查。模型建议包含证据拍 ID，并接受作业的 `skill_instructions`。

## 模型配置

HTTP `POST /api/jobs` 和 MCP 作业工具通过 `models` 接收本次任务的模型配置。每项配置包含
`baseUrl`、`model` 和 `apiKey`，以及可选的 `provider` 和 `reasoning`。例如：

```json
{
  "kind": "arrange",
  "dbPath": "/path/to/story.db",
  "args": {"db_path": "/path/to/story.db", "prompt": "按人物视角分章", "mode": "text", "form": "novel"},
  "models": {
    "llm": {"baseUrl": "https://example.com/v1", "model": "text-model", "apiKey": "<your-key>"}
  }
}
```

小说使用 `mode: "text"`、`form: "novel"`，产出章节和场景。短剧使用
`mode: "video"`、`form: "script"`，产出分集、场景和镜头。视频建库与追加任务使用
同样结构的 `models.vlm`。服务只将本次请求的模型配置传给对应的 worker，作业记录不保存这些字段。

Python 调用方直接传入 `llm=` 或 `vlm=` 客户端。文本适配器也支持通过
`DeepSeekLLM.from_config(path)` 显式读取指定的 JSON 文件。需要展开配置中的环境变量时，
可调用 `load_config(path, environ=...)` 并传入所需变量。

## Prompt

一个任务一个目录：

```text
src/storydb/prompts/tasks/<task>/
  system.md
  output.schema.json
  examples.json        # 可选
```

查找顺序：显式覆盖目录 → `STORYDB_PROMPTS` → 包内。版本锁定找不到时抛错，不静默换版本。代码只校验硬约束（枚举、外键、ordinal、覆盖度、字数），语义交给 LLM。

## 目录

```text
src/storydb/
  api.py                 八个公共函数（文本六个 + 视频两个）
  config.py              JSON 配置发现/合并/校验
  llm/                   LLM Protocol、DeepSeek、FakeLLM
  prompts/               PromptRegistry + 任务目录
  source/                txt/epub → SourceBook
  extract/               六段抽取流水线 + 可复用的 refine
  video/                 视频探测/台词/切镜/视觉/聚场/聚拍/实体图
  db/                    schema、连接、落库
  arrangement/           工具 3
  render/                工具 4
  template/              工具 5
  mcp/                   可选 MCP 适配层
src/storydb/db/schema.sql  27 表 + 8 视图 + 28 触发器（v24）
docs/11-toolkit-architecture.md  设计契约
scripts/                 视频构建与 20 项审计脚本
tests/                   离线测试（FakeLLM，不联网）
```

## MCP（可选）

```bash
pip install -e '.[mcp]'
python -m storydb.mcp                                            # stdio（MCP 客户端默认方式）
python -m storydb.mcp --transport streamable-http --port 8765    # HTTP：http://127.0.0.1:8765/mcp
```

九个公共函数都注册为同名工具：文本六个（`build_prototype`/`build_story`/`arrange`/`render`/`abstract_template`/`instantiate_template`）+ 视频三个（`build_video_story`/`build_video_prototype`/`video_add_episode`）。视频工具额外开放 `work_dir`/`use_llm`/`skip_ocr`/`skip_vlm`/`reuse_cache` 等调试参数；核心库不 import `mcp`。

## 与旧 demo 的关系

旧 `core.py`、`cli.py`、`ingest.py`、`paths.py`、`skills/`、CLI 启动脚本与旧设计文档已经删除；仓库只保留工具集实现。`corpus.py` 仅作为 EPUB 解析的内部工具保留。

设计细节、错误契约、流水线阶段与决策记录见 [docs/11-toolkit-architecture.md](docs/11-toolkit-architecture.md)。
