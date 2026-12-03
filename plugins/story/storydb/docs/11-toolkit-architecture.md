> 当前 schema 为 v25。唯一内置视图是 `v_review_queue`，概览、人物出场与关系等投影由服务查询业务表。下方 v21 架构说明保留为历史，现行迁移和接口见仓库 README。

# StoryDB 工具集架构（v1）

> 状态：T1–T9 与视频直入已实现；当前 schema v21；旧 CLI/skills/legacy 文件已删除。
>
> **v20 说明（2026-11）**：`T0_1_meta` 删除 logline/premise/synopsis/theme_line/notes；`T1_1/T1_7/T1_8/T1_10/T2_3/T2_4/T2_5/T2_6` 的描述列统一为 `description`，`T2_8/T2_9/T2_10/T2_11.meaning` 统一为 `description`；`T3_5_draft` 新增 premise/theme_line。build_story 的抽取链已改为 docs/12 的 R0–R6（`extract.parse` 每划分、`merge.entities` 金字塔、R5 七条、R6 chapters/scenes），本文 §6–§7 的旧 structure/semantics/link/judge 链仅作历史参考。
> 范围：工具集架构与实现契约；对应代码在 `src/storydb/`。
> 目标：把 demo 的 `core.py` 单体重写为八个公共函数（文本六个 + 视频两个）、六段拆书流水线 + 可复用 refine、可替换的 prompt 注册表、外置 JSON 模型配置、与原型同 schema 的模板 DB。

## 0. 一句话结论

工具集是一个**纯 Python 库**：八个公共函数，七个产品工具；一个故事一个 SQLite 文件，schema v21；拆书走“全局句号/划分 → 每划分解析 → 拍/实体归并 → 全局判定 → 章节/场 → 落库”；所有 prompt 放在包内 `prompts/tasks/<task>/`，代码只负责编排、校验、落库；模型接入点/密钥/等级放在外置 JSON，运行时读取；模板是**同 schema 的另一个抽象 DB**，不是新表、不是新列，用 `T0_1_meta.kind=template` 标识。

```text
完整故事 ──build_story──▶ 原型层 T0/T1/T2 + 编排层 T3（忠实映射）
完整故事 ──build_prototype──▶ 原型层 T0/T1/T2
完整视频 ──build_video_story──▶ 原型层 + 镜头/场/拍（复用文本 refine）
原型层 + prompt ──arrange──▶ 追加一份 T3 draft（全局分集 + 逐场贪心）
原型层 + T3 + prompt ──render──▶ 每集一个 .md + manifest + 回写字数
原型层 ──abstract_template──▶ 模板 DB（同 schema，抽象内容，10–20 拍）
模板 DB + prompt ──instantiate_template──▶ 新原型 DB
```

不做：面向用户的 CLI（`python -m storydb.serve` 是集成层的常驻进程，不是命令行工具）、skill 执行器、DB 查询/分析工具、向量检索、结构化 Brief；schema v21 之外的迁移。

### 0.1 实现状态（v0.3.0）

- T1–T9 与视频直入已落地；`tests/` 全量离线测试通过（FakeLLM，不联网）。
- 已加可选 MCP 适配层 `src/storydb/mcp/` 与 wheel 打包校验。
- 旧 `core.py`、`cli.py`、`ingest.py`、`paths.py`、`skills/`、CLI 启动脚本与旧设计文档已删除。
- schema 升到 v21：v18 的模板 `kind` 与表结构保留；v19 增加 T2_2 role/appearance/emotion、T3_3 六镜头列、T3_2.bgm、删 T3_4、加 `v_scene_cast`；v20 删除 `T0_1_meta` 的 logline/premise/synopsis/theme_line/notes，描述字段统一为 `description`，`T3_5` 增加 premise/theme_line；v21 增加 T3_4_shot/T3_3_shot_beat，删 `T3_4_shot.keyframe_path`，视频库构建后删 `T3_3_scene_beat`。
- 写模式打开 v13–v17 DB 时自动迁移；v18–v19 可用 `migrate_db()` 显式迁移；只读模式保留旧版本可读。

---

## 1. 目标与非目标

### 1.1 目标

1. 五个产品工具的能力边界清晰，每个工具只做一件事。
2. LLM 只做语义判断和生成；结构、ID、顺序、枚举、范围、外键、覆盖度、字数、文件路径全部由代码决定。
3. 内置 prompt 与代码解耦：改 prompt 不改 Python，改校验不改 prompt。
4. 模板与实例共用一套 schema，现有 example DB 仍可打开。
5. 工具集不依赖 skill；skill 由上层 agent/工作流拥有，工具集只提供可组合的函数。

### 1.2 非目标

- 不做用户 CLI，不保留 `storydb` console script。
- 不在工具集内执行 skill 的多步骤流程或审核门。
- 不把“查询/DB 分析”做成公共工具；需要时由上层直接读 SQLite 或另建工具。
- 除已批准的 v17 重编号/列变更外不再改 schema：不加 `layer` 列、不加 template/slot 表、不改枚举。
- 不引入结构化 Brief：工具 3/4 的规格都从自由文本 prompt 推断。
- 不保证模板实例化保留同一骨架；模板只是参考。

### 1.3 设计原则

- **深模块**：公共接口只有八个函数；六段流水线、重试、校验、SQLite、prompt 版本都藏在实现里。
- **接口即测试面**：测试用 `FakeLLM` + 临时目录，从八个公共函数进入；内部 stage 也可单独测。
- **依赖注入**：`llm` 和 `prompts` 是显式参数；默认 LLM 读取外置 JSON 配置，默认 prompt 读包内目录。
- **返回结果，不靠打印**：每个函数返回 dataclass 结果；错误用异常类型区分。
- **DB 是唯一领域产物**：T3 只存结构，不存正文；正文只落 `.md`。
- **候选与事实分离**：LLM 输出一律是候选；代码校验通过后才成为 DB 行。

---

## 2. 领域模型与不变量

### 2.1 两层，一个文件

| 层 | 表 | 回答的问题 | 谁写 |
|---|---|---|---|
| 原型层 | T0 工程层、T1 圣经层、T2 结构层 | 故事是什么 | 工具 1/2/5 |
| 编排层 | T3 改编层 | 怎么讲、分几集、每集几场 | 工具 1/3 |

- 一个故事一个 `.db`；T0/T1/T2 与 T3 在同一个库里。
- 同一原型可以有多份编排：`T3_5_draft` 多行，`draft_id` 自增。
- 工具层用“允许写哪些表”做逻辑隔离，不靠物理分库。
- “编排”是叙事编排（分集/分场），不是 agent orchestration。

### 2.2 关键对象

| 对象 | 形态 | 说明 |
|---|---|---|
| `SourceBook` | 内存 dataclass | 书名、卷、章、段、原文 offset；txt/epub 读取后得到 |
| `CanonicalPrototype` | 内存 dataclass | 用稳定 key（`entity:1`、`beat:12`）表示的原型；尚未落库 |
| `StoryDB` | SQLite 文件 | schema v21；T0/T1/T2/T3 |
| `Draft` | `T3_5_draft` 一行 | 一份编排；`parent_draft_id` v1 留空 |
| `Scene` | `T3_2_scene` 一行 | 只存结构；同一 draft 内一拍只能进一场，不同 draft 可复用同一拍 |
| `Template` | 同 schema 的另一个 DB | 抽象内容、10–20 拍、固定功能位；`T0_1_meta.kind=template` |
| `RenderedDraft` | 目录 + manifest | 每集一个 `.md`，不写回 DB 正文 |

### 2.3 不可违反的不变量

1. `src/storydb/db/schema.sql` 的 schema 版本为 21；`PRAGMA user_version = 21`。
2. `T2_1_beat.ordinal` 唯一，落库时连续 `1..N`。
3. `T3_1_episode.no` 在同一个 draft 内唯一；`T3_2_scene.ordinal` 在同一个 episode 内唯一。
4. 文本库的 `T3_3_scene_beat` 以 `(scene_id, beat_id)` 为主键；v24 起不再存 `draft_id`，所属草稿由 scene→episode 推导。视频库构建完成后删除该表，场→拍由 `T3_3_shot_beat`（主键 `shot_id + beat_id`，`UNIQUE(shot_id)`）派生。
4.1 `T3_4_shot.time_ms = end_ms - start_ms`；镜头时长由触发器汇总到场→集→稿，且同一场的所有镜头必须映射同一拍。`T3_4_shot` 不存 `keyframe_path`。
5. `T3_5_draft.word_count`、`T3_1_episode.word_count` 插入时必须为 0；由触发器从场/集汇总，代码不手填。
6. `T1_2_entity` 的 `(kind, name)` 唯一；`T1_3_alias` 的全局别名唯一。
7. `T2_8_foreshadow_beat`：同一伏笔恰好一个 `planted`、至多一个 `paid`/`subverted`；`emphasized` 可多条且必须晚于 `planted`；同一拍最多一条事件。每个事件的 `description` 必填，且必须描述这一拍对伏笔做了什么，不能把 `planted` 的“首次埋设”语义带到 `emphasized`。
8. `T2_9_relation_beat`、`T2_10_alias_beat`：每个关系/称呼最多一个 start、一个 end；关系可有多个 `changed`（公开程度变化），公开程度记在事件上。
9. 模板不是新 schema：同 schema 的另一个 DB，用 `T0_1_meta.kind=template` 标识；`instantiate_template` 先校验 `kind` 再按形状校验。
10. 模板的文本不得残留原故事专名；抽象时做泄漏检查。

---

## 3. 公共 API

### 3.1 公共函数

```python
from pathlib import Path
from typing import Sequence

def build_prototype(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult: ...

def build_story(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult: ...

def arrange(
    db_path: str | Path,
    prompt: str,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: ArrangeOptions | None = None,
) -> ArrangeResult: ...

def render(
    db_path: str | Path,
    draft_ids: Sequence[int],
    prompt: str,
    out_dir: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: RenderOptions | None = None,
) -> RenderResult: ...

def abstract_template(
    db_path: str | Path,
    out_db: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> TemplateResult: ...

def instantiate_template(
    template_db: str | Path,
    out_db: str | Path,
    prompt: str,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> InstantiateResult: ...
```

产品工具与函数对应：

| 产品工具 | 函数 | 写什么 |
|---|---|---|
| 1 完整故事 → 原型 + 编排 | `build_story` | 新 DB 的 T0/T1/T2 + 忠实 T3 |
| 2 完整故事 → 原型 | `build_prototype` | 新 DB 的 T0/T1/T2 |
| 3 原型 + prompt → 编排 | `arrange` | 已有 DB 追加一个 draft |
| 4 原型 + 编排 + prompt → 故事 | `render` | `.md` 文件 + `manifest.json` + 回写字数 |
| 5 原型 ⇄ 模板/实例 | `abstract_template` / `instantiate_template` | 两个新 DB |

`build_story` **不是** `build_prototype()` 之后再调 `arrange()`。它必须在同一进程里保留“章 → 拍”的原文映射；一旦只拿到 DB，`T2_1_beat` 没有 chapter 外键，无法可靠还原章边界。详见 7.1。

### 3.2 结果类型

```python
@dataclass(frozen=True)
class Warning:
    code: str
    message: str
    context: Mapping[str, Any] = field(default_factory=dict)

@dataclass(frozen=True)
class Usage:
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    calls: int = 0

@dataclass(frozen=True)
class BuildResult:
    db_path: Path
    mode: Literal["prototype", "story"]
    counts: Counts
    draft_ids: tuple[int, ...]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]
    elapsed_sec: float

@dataclass(frozen=True)
class ArrangeResult:
    db_path: Path
    draft_id: int
    episode_count: int
    scene_count: int
    assigned_beats: int
    dropped_beats: tuple[DroppedBeat, ...]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]
    report_path: Path | None

@dataclass(frozen=True)
class RenderResult:
    out_dir: Path
    drafts: tuple[RenderedDraft, ...]
    warnings: tuple[Warning, ...]
    usage: Usage

@dataclass(frozen=True)
class RenderedDraft:
    draft_id: int
    dir: Path
    status: str                  # "ok" | "partial" | "failed"
    episodes: tuple[RenderedEpisode, ...]
    total_words: int
    error: str | None = None

@dataclass(frozen=True)
class RenderedEpisode:
    no: int
    title: str
    path: Path | None            # 失败时为 None
    words: int
    scene_count: int

@dataclass(frozen=True)
class TemplateResult:
    template_db: Path
    beat_count: int
    character_count: int
    role_counts: Mapping[str, int]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]

@dataclass(frozen=True)
class InstantiateResult:
    db_path: Path
    counts: Counts
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]
```

`Counts` 至少包含：`entities`、`relations`、`timelines`、`plotlines`、`beats`、`facts`、`foreshadows`、`drafts`、`episodes`、`scenes`。所有结果可 `to_dict()`，供 MCP 返回。

### 3.3 错误

```text
StoryDBError
├─ SourceError                 # 文件不存在、编码、epub 损坏、空文本
├─ SchemaError                 # schema 版本不匹配、缺表
├─ PromptError
│  ├─ PromptNotFoundError
│  └─ PromptFormatError        # 缺 system.md / schema / front matter 非法
├─ ConfigError                 # 配置文件 JSON/schema 非法、profile/tier 不存在、缺必填项
├─ LLMError
│  ├─ LLMRequestError          # 网络、鉴权、超时
│  └─ LLMOutputError           # JSON 解析/ schema 校验失败，重试后仍失败
├─ ValidationError
│  ├─ PrototypeValidationError
│  ├─ ArrangementValidationError
│  ├─ TemplateValidationError
│  └─ TemplateLeakageError
├─ PersistenceError            # 原子写失败、外键/完整性检查失败
└─ RenderError                 # 场景缺失、文件写失败、DB 字数更新失败
```

异常带 `details: dict`，至少包含 `task`、`db_path`、`attempt`、`validation_errors` 中适用的字段。不要用 `sys.exit`。

### 3.4 依赖注入与默认值

- `llm=None`：`get_default_llm()` 在每次调用时读取外置 JSON 配置，构造 `DeepSeekLLM`；缺 key 时在请求阶段抛 `LLMRequestError`，不退出进程。
- 要指定另一份配置，用 `llm=DeepSeekLLM.from_config(path)` 注入；八个公共函数不增加 `config` 参数。
- `prompts=None`：加载包内 `storydb/prompts/tasks`；`STORYDB_PROMPTS` 可指向外部覆盖目录。
- 测试注入 `FakeLLM` 和临时 `PromptRegistry`，不触网。
- `options` 只放行为开关，不放依赖对象。

```python
@dataclass(frozen=True)
class BuildOptions:
    overwrite: bool = False
    kind: str | None = None        # 可选：强制 T0_1_meta.kind；不给则由代码推断 + meta pass
    max_chapter_chars: int = 12000  # 实际上限还会被 extract.structure 的 max_tokens 收紧
    merge_batch: int = 150
    link_window: int = 120
    max_repair_attempts: int = 2
    max_workers: int = 1          # >1 时章节内按段并发调用 LLM；结果与串行一致
    strict: bool = True           # 质量警告是否升级为错误；DB 不变量始终是错误

@dataclass(frozen=True)
class ArrangeOptions:
    max_scenes_per_episode: int = 40
    max_repair_attempts: int = 2
    write_report: bool = True
    report_path: Path | None = None   # 默认 <db>.draft-<id>.report.json

@dataclass(frozen=True)
class RenderOptions:
    overwrite: bool = False
    target_words_per_episode: int | None = None
    fail_fast: bool = False
    include_heading: bool = True
    scene_separator: str = "\n\n"
    seam_check: bool = True

@dataclass(frozen=True)
class TemplateOptions:
    min_beats: int = 10
    max_beats: int = 20
    max_characters: int = 12
    max_roles_per_type: int = 4
    overwrite: bool = False
    strict_leakage: bool = True
    diagnose: bool = True          # 实例化后跑一次 template.diagnose
    enrich: bool = True            # 诊断后补结构链接与 importance，不生成文本
```

### 3.5 LLM 配置（外置 JSON）

模型接入点、密钥、超时和“等级”不写死在代码里。默认路径下，`get_default_llm()` 在**每次调用时**读取配置；需要固定一份配置时用 `DeepSeekLLM.from_config(path)` 注入 `llm`。

**文件发现与合并**

1. 包内 `storydb/config.default.json`：只含非敏感默认值。
2. 用户配置：`$XDG_CONFIG_HOME/storydb/config.json`；未设置 `XDG_CONFIG_HOME` 时用 `~/.config/storydb/config.json`。
3. 项目配置：`./storydb.config.json`。
4. `STORYDB_CONFIG` 或显式路径：只读这一份（叠加在包内默认值上），不再读 2/3。

1→3 逐层深合并，后者覆盖前者；对象递归合并，数组整体替换。`STORYDB_CONFIG`/显式路径优先于发现链。

**结构**

```json
{
  "version": 1,
  "default_profile": "deepseek",
  "default_tier": "standard",
  "profiles": {
    "deepseek": {
      "base_url": "https://api.deepseek.com",
      "api_key": null,
      "api_key_env": "DEEPSEEK_API_KEY",
      "timeout_sec": 240,
      "max_retries": 2,
      "tiers": {
        "fast":     {"model": "deepseek-chat",     "max_tokens": 4000,  "temperature": 0.1},
        "standard": {"model": "deepseek-chat",     "max_tokens": 8000,  "temperature": 0.1},
        "deep":     {"model": "deepseek-reasoner", "max_tokens": 12000, "temperature": 0.3}
      }
    }
  },
  "tasks": {
    "extract.structure": "standard",
    "extract.evidence_conflict": "standard",
    "extract.semantics": "standard",
    "merge.entities": "deep",
    "link.causality": "deep",
    "template.abstract": "deep",
    "template.instantiate": "deep",
    "template.diagnose": "deep"
  }
}
```

- **profile**：一个接入点（`base_url` + 密钥 + 超时 + 重试 + 三档模型）。
- **tier / 等级**：`fast` / `standard` / `deep`，每档给 `model/max_tokens/temperature`；任务表把 task 映射到 tier，未映射的 task 用 `default_tier`。
- 新增任务不必改代码：在 `tasks` 里加一行即可；未知 task 键保留，不报错。
- `config.schema.json` 校验结构；`version` 必填；未知字段报 `ConfigError`（`tasks` 下的 task 名除外），防止拼写错误静默生效。

**密钥与覆盖顺序**

从高到低：

1. `DeepSeekLLM(...)` 显式参数。
2. 环境变量：`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`、`STORYDB_PROFILE`、`STORYDB_TIER`。
3. 配置文件里的 profile/tier。
4. 包内默认值。

- `api_key` 允许直接写（用户要求），也支持 `api_key_env` 与字符串里的 `${VAR}`；缺变量报 `ConfigError`，不静默变空。
- JSON 里写了 `api_key` 时，推荐把文件加入 `.gitignore` 并设为 `0600`；POSIX 下权限过宽只给 `Warning`，不阻断。
- 密钥不进入异常 message、`repr`、日志或 usage 记录；`LLMConfig.__repr__` 用 `***`。
- 缺 key 不在 import/构造时退出；第一次真正请求时抛 `LLMRequestError`，由上层决定是否重试。

**参考的常见做法**（只借鉴模式，不照抄）：

- Aider 的 `.aider.conf.yml`：home → git root → cwd 逐层覆盖，`--config` 可只读指定文件，密钥可放配置或 `.env`。[aider_conf](https://aider.chat/docs/config/aider_conf.html)
- LiteLLM 的 `model_list`：对外 `model_name` 与 `litellm_params`（`model`/`api_base`/`api_key`/`temperature`/`max_tokens`）分离，密钥用 `os.environ/VAR` 间接引用。[configs](https://docs.litellm.ai/docs/proxy/configs.md)
- simonw/llm 的 `keys.json`：密钥集中在配置目录，用 `llm keys set` / `llm keys path` 管理，配置与密钥分离。[commit](https://github.com/simonw/llm/commit/246266bee7a2ebcf947552e5f4fdd34bd740f4b0)

### 3.6 路径与原子性

- `build_prototype` / `build_story` / `abstract_template` / `instantiate_template`：`out_db` 默认必须不存在；`overwrite=True` 时用临时文件写完、`PRAGMA foreign_key_check` + `integrity_check` 通过、关闭后再 `os.replace` 覆盖。失败不留下半成品。
- `arrange`：在已有 DB 上开事务；失败 `ROLLBACK`，不留下半个 draft。
- `render`：先写临时文件，成功后 `os.replace`；每集写完再更新该集所有场的 `word_count`（一个事务）。DB 更新失败则删掉刚写的文件并抛 `RenderError`。
- `out_dir/draft-<id>/` 是工具拥有的目录；`overwrite=False` 时已存在就报错，不删除用户文件。`overwrite=True` 只清理本工具生成的 `ep-*.md` 和 `manifest.json`。

### 3.7 MCP 适配层

- `storydb/mcp/server.py` 暴露同名九个工具（文本六个 + 视频三个）；参数/返回值用 JSON Schema 描述，路径转字符串。
- 视频工具开放 `work_dir`/`use_llm`/`skip_ocr`/`skip_vlm`/`reuse_cache` 等构建参数；`video_add_episode` 另接受 `draft_id`/`episode_no`/`merge_workers`/`keep_work_db`。
- `mcp` 是可选依赖：`pip install storydb[mcp]`；核心库不 import `mcp`。
- 不提供面向用户的 `storydb` CLI；`python -m storydb.mcp` 与 `python -m storydb.serve` 只是集成层进程的启动方式。
- `python -m storydb.serve` 在**同一个端口**上同时提供 `/api`（宿主用）与 `/mcp`（agent 用），鉴权是纯 ASGI 的 Bearer 中间件，失败回 403。
- 九个公共函数保持同步签名；进度与取消由 `serve/observe.py`（模块级 sink）在 pass 边界发出，作业语义在 `storydb/serve` 里，不回到领域函数。

### 3.8 serve 层（协议适配，不是领域逻辑）

- 定位：把"库"变成"宿主可监管的常驻服务"。它只做协议转换、进程生命周期、作业账本，**不写 SQL、不拼 prompt**。
- 唯一反向依赖：`extract/` 的 runner 与 pipeline 在 pass 边界调用 `serve/observe.emit_*`；这是"领域代码知道观测点存在"的最小代价，换来不改九个函数签名。
- 依赖方向补一条：`serve → api / mcp / db`；`extract → serve.observe`（仅事件，无状态）。

#### 图谱和搜索

`/api/projects/{projectId}/graph` 返回 16 种节点（包括状态变化）和它们的连线；镜头与场、章节、草稿一起返回。状态变化节点可通过记录接口编辑，并连接对应实体及事件拍。

`/api/projects/{projectId}/search` 的 `scope=label` 匹配图上显示的标题，`scope=full` 另外匹配存储表中的字段，并通过外键将档案和关联表命中定位到节点。传入 `all=1` 时返回全部命中及可直接打开原始数据的独立表命中；默认结果仍受 `limit` 限制。

---

## 4. LLM 与代码的边界

### 4.1 分工表

| 决策 | LLM | 代码 |
|---|---|---|
| 章/段边界、offset、卷划分 | 否 | 是 |
| 实体、关系、情节线、拍、事实、世界规则、主题 | 提出候选 | 归一化、去重、枚举/范围校验 |
| 因果边、知识/状态锚点 | 判断语义 | 按句索引切原文/拍；校验 key/基数/上限 |
| 时间线归属与 `story_time_order` | 判断 | 建时间线、排序、默认主线 |
| 分集、每集覆盖哪些拍 | 提出计划 | 校验覆盖、编号、丢拍原因 |
| 逐场切分 | 提出一场 | 校验剩余拍、场号、时长分配 |
| 正文 | 生成 | 装配上下文、校验场景齐全、写文件、计字数 |
| 模板抽象/实例化 | 生成 | digest、功能位检查、泄漏检查、落库 |
| ID/FK/ordinal/word_count/文件路径 | **禁止** | 是 |
| 重试、修复、缓存、usage | 否 | 是 |

一句话：**LLM 决定“故事里有什么、意味着什么”；代码决定“它在库里是哪一行、合不合法、写到哪”。**

### 4.2 禁止 LLM 做的事

- 生成或修改数据库 ID、外键、`ordinal`、`draft_id`。
- 直接决定 `word_count`、`duration_sec` 的最终值（可以给建议，代码归一化）。
- 输出 schema 之外的枚举值；代码不“猜”成合法值，而是重试/报错。
- 在模板里保留原故事专名、原文引文、evidence 字段。
- 决定文件路径、是否覆盖、事务边界。

### 4.3 启发式边界

- 场景头不推断：story 模式的 `extract.structure` 必须输出 `slugline`/`int_ext`/`time_of_day`，代码只校验并落库；prototype 模式不要求这三项。缺字段或枚举非法时进入修复轮，最终不合法就报错，不用代码猜。
- 伏笔类型、关系强度/公开度、实体 kind：由对应 pass 输出枚举；缺字段或非法值进入修复轮，最终不合法就报错，不再用 schema 默认值兜底。
- 时间线：`resolve.timelines` 必须覆盖所有拍并给出全书唯一的先后顺序；`assignments` 按故事时间从早到晚排列 `[拍序号, 时间线 key]`，数组下标就是 `story_time_order`。缺项或重复进入修复轮，不再由代码建 `main` 或按章节位置猜闪回。
- 字数：拆书取原文 span 长度；创作取正文计数函数结果；绝不用 LLM 报的数。

### 4.4 重试、修复、缓存

- 每次 LLM 调用：JSON 解析失败或 schema 校验失败 → 把错误列表附回，最多 `max_repair_attempts` 次；仍失败抛 `LLMOutputError`。
- 领域校验失败（如 beat key 不存在）同样走修复；修复消息只带必要的错误，不重发整本原文。
- `CachingLLM` 的 key = `model + task + prompt_hash + system + user + temperature + max_tokens`；`prompt_hash` 包含 prompt 版本、system、schema、examples。改 prompt 自动失效。
- `Usage` 按调用累加；原始响应可选落 `cache/raw/`，不默认写项目目录。
- 并发：`max_workers=1` 串行；>1 时 structure 在每个章节内 fan-out、收集后按原顺序消费（章节之间串行，context 每章冻结一次），addresses 与当前章节交错执行，semantics 全量 fan-out 后按提交顺序消费。消费顺序与串行一致。

---

## 5. Prompt 注册表

### 5.1 目录

```text
src/storydb/prompts/
  __init__.py
  registry.py
  context.py              # 把结构化输入装配成 user message；不含指令性文案
  tasks/
    extract_structure/
      system.md
      output.schema.json
      examples.json        # 可选
    extract_evidence_conflict/
    extract_semantics/
    merge_entities/
    merge_plotlines/
    resolve_timelines/
    link_cast/
    link_causality/
    link_events/
    judge_foreshadow/
    judge_relation_alias/
    judge_timeline_edges/
    arrange_plan/
    arrange_scene/
    render_episode/
    render_seam/
    template_abstract/
    template_instantiate/
    template_diagnose/
```

- `system.md`：唯一存放指令的地方；静态文本，不拼业务数据。
- `output.schema.json`：LLM 输出的 wire contract；根必须是 object；用 `jsonschema` 校验。
- `examples.json`：可选 few-shot，列表元素 `{input, output}`；`output` 必须通过同一 schema。
- 用户消息由 `context.py` 按固定 section 装配（`【任务】【故事圣经】【本集计划】…`）；section 标签不是 prompt 指令，指令只在 `system.md`。
- v1 不引入 `user.md`；如果以后需要模板化 user 消息，再加文件，不改注册表接口。

`system.md` 文件头：

```markdown
---
task: extract.structure
version: 1
---

你是……
```

解析规则：首行 `---`，逐行 `key: value` 到下一个 `---`；只支持标量。`task` 必须等于目录路径的点号形式，`version` 必须正整数。

### 5.2 加载、覆盖、版本

```python
class PromptRegistry:
    def __init__(
        self,
        overrides: Path | None = None,
        versions: Mapping[str, int] | None = None,
    ): ...
    def get(self, task: str, version: int | None = None) -> Prompt: ...
    def list(self) -> tuple[str, ...]: ...
```

- 查找顺序：显式 `overrides` 目录 → `STORYDB_PROMPTS` → 包内 `tasks/`。
- `versions` 是任务 → 版本锁定；锁定的版本找不到就抛 `PromptNotFoundError`，不静默换版本。
- `Prompt` 含 `task/version/system/schema/examples/source_path/hash`；结果里记录 `prompt_versions`。
- 覆盖目录只替换同名 task/version；缺的任务回退包内。外部 prompt 必须通过格式校验，否则 `PromptFormatError`。
- 加载时校验：`system.md` 非空；schema 是合法 JSON Schema；examples 通过 schema；front matter 的 task/目录一致。

### 5.3 任务清单

| task | 阶段 | 调用粒度 | 输出根 |
|---|---|---|---|
| `extract.structure` | 结构 | 每章/段 | entities/relations/plotlines/beats/timeline_hints |
| `extract.evidence_conflict` | 结构修复 | 每段冲突时 | 拍的句子范围重分配 |
| `extract.addresses` | 结构 | 每章/段 | 人物称呼（speaker/target/term/type） |
| `extract.semantics` | 语义 | 每章/段 | facts/knowledge_candidates/state_change_candidates/foreshadows/world_rules/themes |
| `merge.entities` | 归并 | 每 150 个局部实体 | clusters |
| `merge.plotlines` | 归并 | 全书一次 | 统一情节线（≤10） |
| `merge.foreshadows` | 归并 | 全书一次 | 重复伏笔聚类 |
| `resolve.timelines` | 归并 | 按章组/全书 | 时间线 + 拍归属（≤6） |
| `synthesize.meta` | 归并 | 全书一次 | T0_1_meta 的 title/kind/language/logline/premise/synopsis/theme_line |
| `link.cast` | 拍联系 | 每 120 拍 | beat_entity/location/pov/plotline |
| `link.causality` | 拍联系 | 每 120 拍 | beat_edge |
| `link.events` | 拍联系 | 每 120 拍 | fact reveal/knowledge/state 锚点 |
| `judge.foreshadow` | 全局判定 | 全书一次 | 最终伏笔事件（一埋、可多强调、至多一收/反转；meaning 必填） |
| `judge.plotlines` | 全局判定 | 每 80 条连接 | beat_plotline 的具体 meaning |
| `judge.relation_alias` | 全局判定 | 全书一次 | 关系/称呼 start/end/changed + 公开程度 |
| `judge.timeline_edges` | 全局判定 | 全书一次 | story_time_order + 跨窗因果边 |
| `arrange.plan` | 工具 3 | 每 draft 一次 | 分集 + 拍分配 + 丢拍 |
| `arrange.scene` | 工具 3 | 每场一次 | 单场 |
| `render.episode` | 工具 4 | 每集一次 | 场景正文 + 本集摘要 |
| `render.seam` | 工具 4 | 第 2 集起每集一次 | 判定开头是否复述上一集；必要时重写第一场 |
| `template.abstract` | 工具 5 | 每原型一次 | 模板结构 |
| `template.instantiate` | 工具 5 | 每模板+prompt 一次 | 完整新原型（含富字段） |
| `template.diagnose` | 工具 5 | 实例化后一次 | 诊断并改写后的完整原型 |

`output.schema.json` 是 LLM 输出的真源；`types.py` 的 dataclass 是领域真源；两者之间有一层显式映射和测试。不要假设它们自动一致。

---

## 6. 拆书流水线

### 6.0 预处理（代码）

1. 读 txt/epub：编码探测、HTML 清洗、段落归一化。
2. 识别卷/部/章标题；识别不到就用空行/长度切章，记 `Warning`。
3. 超长章在段落边界切段。实际分段上限取 `min(max_chapter_chars, 0.6 × extract.structure 的 max_tokens)`：后者是输出 token 上限，按 0.6 原文字符/token 折算，给修复轮和不同文本密度留出余量；发生收紧时记 `extract.chapter_budget_clamped` 警告。每段保留 `chapter_index`、`segment_index`、原文 `start/end`。
4. 产出 `SourceBook`；后续所有 evidence 定位都相对原文 offset。

### 6.1 结构 pass（LLM，按章/段）

输入：章节标题、正文、上一章最后几条拍摘要、已出现的实体/情节线简表（帮助复用名字，不要求 LLM 输出全局 ID）。

输出：

```json
{
  "entities": [
    {"key": "e1", "kind": "character", "name": "…", "description": "…",
     "importance": 4, "role": "主角", "aliases": ["…"],
     "profile": {"want": "…", "need": "…", "wound": "…", "lie": "…",
                 "arc_start": "…", "arc_end": "…"}}
  ],
  "relations": [
    {"from": "e1", "to": "e2", "kind": "enemy", "label": "…",
     "directed": 1, "strength": 4, "publicity": "public"}
  ],
  "plotlines": [
    {"key": "p1", "name": "…", "kind": "main", "premise": "…"}
  ],
  "beats": [
    {"key": "b1", "title": "…", "summary": "…", "function_tag": "转折",
     "goal": "…", "obstacle": "…", "outcome": "…",
     "value_from": "…", "value_to": "…", "emotion": -2, "tension": 7,
     "story_time_text": "…", "timeline_hint": "main",
     "slugline": "内 旧公寓客厅 夜", "int_ext": "内", "time_of_day": "夜",
     "sentence_start": 3, "sentence_end": 5}
  ]
}
```

- `slugline`/`int_ext`/`time_of_day` 只在 story 模式必填；prototype 模式不输出。
- **不填** `beat_entity`、`beat_edge`、`beat_plotline`、伏笔事件、knowledge/state 锚点；这些是第 4 段的事。
- 拍不填 `location_entity_id` / `pov_entity_id`；由第 4 段定。
- `role` 是自由文本（落 `T1_4_character_profile.role`），可写“主角/对手/盟友”等叙事位；模板阶段沿用这些功能位名称，不强制映射到固定枚举。
- `sentence_start`/`sentence_end` 是 1 基、闭区间，指向 `payload.sentences` 的编号；代码按索引切出原文与 offset，不再做字符串 `locate` 或整段兜底。索引越界或 `start > end` 进入修复轮，最终仍不合法则报错。
- 同一段内不同拍的句子范围不能重叠；冲突时调用 `extract.evidence_conflict` 重新分配，成功记 `extract.evidence_conflict_resolved`，仍冲突则报错。
- 全局 `ordinal` 由代码按章/段/拍顺序分配，不信任 LLM 的序号。

### 6.2 语义 pass（LLM，按章/段）

输入：正文 + 本段结构输出（实体 key、拍 key/title/summary）。拍只作为上下文，不要求填拍下标。

输出：

```json
{
  "facts": [
    {"key": "f1", "statement": "…", "kind": "secret", "truth": 1,
     "about": "e1", "importance": 4,
     "sentence_start": 3, "sentence_end": 4}
  ],
  "knowledge_candidates": [
    {"fact": "f1", "entity": "e2", "state": "suspects",
     "sentence_start": 3, "sentence_end": 4}
  ],
  "state_change_candidates": [
    {"entity": "e1", "field": "location", "old_value": "…",
     "to": "…", "reason": "…", "sentence_start": 5, "sentence_end": 5}
  ],
  "foreshadows": [
    {"key": "s1", "subject": "…", "kind": "chekhov_gun",
     "importance": 2, "note": "…"}
  ],
  "world_rules": [
    {"key": "w1", "kind": "social", "name": "…", "statement": "…",
     "cost": "…", "limits": "…", "exceptions": "…", "enforcement": "…"}
  ],
  "themes": [{"name": "…", "statement": "…", "motif": "…"}]
}
```

- 人物 `profile.identity/occupation` 只写本片段阶段；代码按章节顺序拼成阶段链（如“阶段甲 → 阶段乙 → 阶段丙”）。`arc_start/arc_end` 写心理/价值起点终点，不写剧情梗概。
- 人物称呼由独立 `extract.addresses` 每段抽取；`speaker/target` 用局部实体 key，`term` 限 1–12 字，代码做形态校验后写入 alias。
- 所有“发生在哪一拍”的字段都不填；只给 `sentence_start`/`sentence_end` 句索引（可空）。
- `knowledge` 的 `since_beat_id`、`state_change.beat_id`、`fact.reader_reveal_beat_id` 由第 4 段锚定；锚不上就丢弃并记 `Warning`（`T2_6.since_beat_id` 是 NOT NULL）。
- 伏笔本体在这里建；埋/强调/收的事件在第 4 段，最终一埋一收在第 5 段裁定。

### 6.3 归并 pass（代码 + LLM）

顺序：

1. **代码精确归并**：实体按 `(kind, 归一化 name)`；别名并入；描述取最长，importance 取最大。关系端点归一化后去重。事实按归一化 statement 去重。伏笔按归一化 subject 去重。世界规则/主题按归一化 name/statement 去重。情节线先按归一化 name 去重。
2. **`merge.entities`**：只把“名字不同但可能同一人/物”的簇交给 LLM；批大小 `merge_batch`。输出 `{clusters:[{canonical_key, members, canonical_name, description, aliases}]}`。失败退化为精确归并 + `Warning`，不阻塞。
3. **地点归并（代码）**：只合并“短地名 + 站/车站/驿/机场/港口/码头/港”后缀的成对地点（如某城/某城车站），保留更长站名；重映射拍/关系/知识引用。与规范名同长度、仅一字之差的地点别名视为错字丢弃。不同粒度地点不合并。
4. **`merge.plotlines`**：把候选情节线统一到 ≤10 条；输出成员映射。失败保留按拍数最多的 10 条。
5. **`merge.foreshadows`**：对重复伏笔做语义聚类；输出 canonical/kind/importance/members。事件由代码合并、去重；无法判断时保持独立。失败只做精确 subject 去重并记 `Warning`。
6. **世界规则归并（代码）**：按去掉空白/“的”/标点后的 name 分组；同组保留第一条并补齐 cost/limits/exceptions/enforcement/note，避免同一设定重复。
7. **`resolve.timelines`**：按 `timeline_hint` 和时间文本分组，输出时间线及拍归属。`assignments` 是 `[拍序号, 时间线 key]` 二元数组，按故事时间从早到晚排列，数组下标即 `story_time_order`（第 1 项=1）。schema 要求 `timelines` 非空、key/name/kind 合法唯一，`assignments` 覆盖全部拍、拍序号为正整数且不重复、timeline 存在；代码只校验并按数组顺序落值，不再合并、截断或凭空补 `main`，不合法进入修复轮，最终仍不合法则报错。
8. **`synthesize.meta`**：全书一次，输入源标题/作者/语言 + canonical digest（实体、情节线、主题、拍摘要），输出 `T0_1_meta` 的 title/kind/language/logline/premise/synopsis/theme_line。schema 要求 title/kind/language 必填，kind 必须命中枚举；代码直接采用 LLM 输出，不再用源标题/章数推断/首拍摘要兜底，不合法进入修复轮，最终仍不合法则报错。
9. 代码分配稳定 key：`entity:1`、`plotline:1`、`timeline:1`、`beat:1`、`fact:1`、`foreshadow:1`、`world_rule:1`、`theme:1`、`relation:1`；拍 `ordinal` 连续 `1..N`。

产出 `CanonicalPrototype`：全部用 key，不含 DB ID；每个 beat 带 `source_span`（章/段/起止）。这一步不写库。

### 6.4 拍联系 pass（LLM，按窗口）

窗口默认 120 拍；每个窗口三个任务：

**`link.cast`**

```json
{
  "beat_entities": [{"beat": "beat:1", "entity": "entity:2", "role": "actor"}],
  "beat_locations": [{"beat": "beat:1", "entity": "entity:5"}],
  "beat_povs": [{"beat": "beat:1", "entity": "entity:2"}],
  "beat_plotlines": [{"beat": "beat:1", "plotline": "plotline:1", "meaning": "推进"}]
}
```

- `role` 只能是 `actor/witness/mentioned`；每拍实体 ≤8，情节线 ≤3。
- location 必须是 `kind='location'`；pov 必须是 character；不合法就丢弃并记 `Warning`。

**`link.causality`**

```json
{
  "edges": [{"from": "beat:1", "to": "beat:3", "kind": "causes",
             "note": "为什么是因果，不是先后"}]
}
```

- 用反事实提问（“如果没有 A，B 还会发生吗？”）；每窗口最多 15 条边；去重；禁止自环。
- 代码只把拍摘要、句范围与结构上下文交给 LLM；因果判断由 LLM 完成。

**`link.events`**

```json
{
  "fact_reveals": [{"fact": "fact:1", "beat": "beat:4"}],
  "knowledge_anchors": [{"fact": "fact:1", "entity": "entity:2",
                          "state": "suspects", "since_beat": "beat:4",
                          "learned_from": "…"}],
  "state_change_anchors": [{"entity": "entity:1", "field": "location",
                             "beat": "beat:4", "old_value": "…",
                             "new_value": "…", "cause": "…"}]
}
```

- 进来之前，代码按句索引把语义条目锚到拍（`reveal_beat`/`since_beat`），把已锚定的拍作为候选提示；LLM 只确认/改判。
- 每个锚点必须引用本窗口或之前已存在的 key；未知 key 丢弃并记 `Warning`。
- `link.events` 不再产出伏笔事件；伏笔的埋设/强调/回收/反转统一由 `judge.foreshadow` 全量判定。

### 6.5 全局判定 pass（LLM，全书级）

拆成三个任务，避免一次输出过大：

1. **`judge.foreshadow`**：对全书每条伏笔输出完整、权威的事件表；必须覆盖全部伏笔，恰好一个 `planted`，非 planted 事件都晚于 planted，至多一个 `paid`/`subverted`，每个事件 meaning 必填。代码只做领域校验与排序，不再补事件、改状态或填 meaning。没有回收的伏笔允许存在，但记 `Warning`。
2. **`judge.relation_alias`**：给每个关系/称呼选一个 start 和一个 end（可空），并写 `meaning`；关系本身不再有 `status` 列。
3. **`judge.timeline_edges`**：给每个 beat 分配 `story_time_order`（全书唯一，1=最早；同时发生用相邻序号并在 `story_time_text` 说明）；补跨窗口因果边；确认时间线归属。

输入是压缩 digest：`ordinal/title/40 字摘要/timeline/function/关键实体`，不送全文。输出仍用 key；代码做最终基数/外键校验。

### 6.6 落库（纯代码）

1. 校验 `FinalPrototype`：key 全部可解析；枚举/范围；拍 ordinal 连续；边端点存在；伏笔基数；关系/称呼基数；`T1_2_entity` 唯一。
2. 建临时 DB：应用 `schema.sql`；`foreign_keys=ON`。
3. 按依赖顺序插入：`T0_1_meta` → T1（timeline/entity/alias/profile/relation/world_rule/plotline/theme）→ T2（beat/beat_entity/beat_edge/foreshadow/fact/knowledge/state_change/foreshadow_beat/relation_beat/alias_beat/beat_plotline）。
4. `T1_4_character_profile`、`T1_5_location_profile`、`T1_6_faction_profile` 由触发器建空行，代码再 UPDATE 填充；UPDATE 影响 0 行时补 INSERT。
5. `PRAGMA foreign_key_check`、`PRAGMA integrity_check`；通过后关闭、`os.replace` 到目标路径。
6. 任何失败：删临时文件，抛 `PersistenceError`，不触碰目标。

### 6.7 失败与部分结果

- 单章结构/语义失败：重试；仍失败则整次 build 失败，不写半成品。v1 不做“跳过坏章继续”。
- 归并/拍联系部分失败：能降级的降级（精确归并、少几条边），记 `Warning`；破坏不变量的失败直接抛。
- 修复次数、每次调用的 task/耗时/usage 记录在结果与可选 raw 日志里。

---

## 7. 工具 1：`build_story` 忠实编排

### 7.1 为什么不能拆成两次公共调用

`T2_1_beat` 没有 chapter 外键；忠实的“章→集、拍→场”依赖原文 span。`build_story` 在同一个进程里跑完抽取，保留 `SourceMap`：

```python
@dataclass(frozen=True)
class BeatSourceSpan:
    beat_key: str
    chapter_index: int
    segment_index: int
    start: int          # 相对章原文
    end: int
```

`build_prototype` 丢弃这个 map；之后只能走工具 3 的语义重排。这是有意的边界，不是缺陷。

### 7.2 映射规则

| 原文/原型 | T3 |
|---|---|
| 卷/部（识别到） | 一个 `T3_5_draft`；没有卷则全书一个 draft |
| 章 | 一个 `T3_1_episode`，`no` 在 draft 内 1..M |
| 拍 | 一个 `T3_2_scene`，`ordinal` 在集内 1..K |
| `T2_2_beat_entity` | `T3_4_scene_entity`，角色优先级 actor > witness > mentioned |
| beat 的 location/pov | scene 的 location/pov |
| beat evidence span 长度 | scene `word_count`（原文实际字符数） |
| beat summary | scene summary |
| 章节标题 | episode title |
| 书名/卷名 | draft title |

- 没有拍的章：仍建 episode，场景为空，`word_count=0`，记 `Warning`。
- 拍跨章：以 evidence 起点所在章为准；超出部分截断到章尾，记 `Warning`。
- 一拍一场，不拆拍。v24 起 `T3_3_scene_beat` 不再存 `draft_id`。
- episode 的 logline/hook/cliffhanger 由代码从首/末拍 summary/title 确定性填充，不调 LLM。
- scene 的 location/pov 只取该拍自己的 `T2_2_beat_entity`/`T2_1_beat` 外键，缺失就保持 NULL；不再跨拍或按集继承。
- scene 的 `story_time_text` 原样取该拍的值，不推断、不改写。

### 7.3 场景头

- story 模式的 `extract.structure` 逐拍输出 `slugline`/`int_ext`/`time_of_day`；三者必填，`int_ext` 取 `内`/`外`/`内外`，`time_of_day` 取 `日`/`夜`/`晨`/`黄昏`/`不定`。prototype 模式不输出这三项。
- 场标题行直接使用该拍的 `slugline`；缺失直接报错，不再用地点名或章节标题兜底。
- `T3_2_scene.int_ext`、`T3_2_scene.time_of_day` 随之落库；不再保持 NULL。

### 7.4 原子性

- `build_story` 在临时 DB 里一次写入 T1/T2 + T3；全部校验通过才替换目标文件。
- `BuildResult.mode="story"`，`draft_ids` 非空；`build_prototype` 的 `draft_ids` 为空。

---

## 8. 工具 3：`arrange`

### 8.1 全局分集

`arrange.plan` 输入：原型 digest（全部拍的 ordinal/title/summary/function/emotion/tension/plotline/entities）、meta、用户 prompt。输出：

```json
{
  "draft": {"title": "…", "logline": "…", "form": "script"},
  "episodes": [
    {"no": 1, "title": "…", "logline": "…", "hook": "…",
     "cliffhanger": "…", "beat_ordinals": [1, 2, 5],
     "reason": "为什么这些拍放一集"}
  ],
  "dropped": [
    {"beat_ordinal": 9, "reason": "与主线无关，建议删"}
  ]
}
```

代码校验：

- `form` 必须在 `T3_5_draft.form` 枚举内；不合法重试，不猜。
- 每集 `title`/`logline`/`hook`/`cliffhanger` 必填；缺字段进入修复轮，最终不合法就报错。
- episode `no` 由代码重排为连续 `1..N`；LLM 的编号只作参考。
- 每个 beat ordinal 至多出现一次；`episodes[].beat_ordinals` 与 `dropped` 的并集必须覆盖全部拍。
- 漏掉的拍：写入 `errors` 触发修复；仍漏则抛 `ArrangementValidationError`，不再自动放入 `dropped` 或伪造原因。
- 重复的拍：保留第一次，后面的删掉并记 `Warning`。
- 每集至少一个拍；空集写入 `errors`，仍空则报错，不合并、不丢弃。
- 集内拍顺序保留 LLM 给的叙事顺序，不按 ordinal 强行排序（闪回/双线需要）。

### 8.2 逐场贪心

对每一集：

```text
remaining = episode.beat_ordinals
scenes = []
while remaining:
    scene = llm(arrange.scene, episode, remaining, scenes, prompt)
    validate scene.beat_ordinals 是 remaining 的非空子集、无重复
    scenes.append(scene)
    remaining -= scene.beat_ordinals
    if len(scenes) >= max_scenes_per_episode and remaining:
        raise ArrangementValidationError("场数超过上限，仍有拍未分配")
```

`arrange.scene` 输出：

```json
{
  "slugline": "内 地点 夜",
  "int_ext": "内",
  "time_of_day": "夜",
  "location": "地点名",
  "pov": "人物名",
  "story_time_text": "…",
  "summary": "这一场发生什么",
  "beat_ordinals": [2, 3],
  "reason": "为什么这几拍合一场"
}
```

- `location`/`pov` 只按名字/别名精确匹配现有实体；匹配不到就置 NULL，**不回退到 beat、不沿同集上一场继承、不新建实体**。
- `slugline`/`int_ext`/`time_of_day`/`summary` 必填；缺字段或枚举非法时进入修复轮，最终不合法就报错，不再由代码拼地点名/beat 标题或填默认值。
- `story_time_text` 只取 LLM 给出的值；缺省就是 NULL，不回退到 beat。
- 时长：先收集场，等该集所有场确定后，如果 episode 有 `duration_sec` 目标，按每场拍数比例分配，余数给最后一场；LLM 不负责算术。
- 场号由代码按顺序赋 `1..K`；不信任 LLM 的 ordinal。

### 8.3 覆盖、丢拍与顺序

- `arrange` **只决定取舍与顺序**：可以把拍分配到不同集、调整集内顺序、或放进 `dropped`；
- **不能新增拍，也不能改写已有拍的内容**；任何“补拍/改拍”的建议都不属于 `arrange` 的职责。
- 丢拍必须在 `ArrangeResult.dropped_beats` 里逐条给出 ordinal/title/reason。
- 不生成 `suggestions`/`continuity_notes`。
- 报告默认写 `<db>.draft-<id>.report.json`；`write_report=False` 时只返回。

### 8.4 落库

1. 插入 `T3_5_draft`：`title/logline/form`，`word_count=0`，`parent_draft_id=NULL`。
2. 插入 `T3_1_episode`：`no/title/logline/hook/cliffhanger/duration_sec`，`word_count=0`。
3. 插入 `T3_2_scene`：`episode_id/draft_id/ordinal/slugline/int_ext/location_entity_id/time_of_day/story_time_text/summary/duration_sec/word_count=0/pov_entity_id`；`int_ext`/`time_of_day` 必填。
4. 插入 `T3_3_scene_beat`：每个 beat 一行，带 `scene_id/beat_id`；插入前代码保证同一 draft 内无重复 beat。
5. 插入 `T3_4_scene_entity`：该场所有 beat 的 `T2_2_beat_entity` 并集，角色取最强（actor > witness > mentioned）。
6. 事务提交；失败回滚，不留下半个 draft。

`arrange` 不删除已有 draft；每次调用追加一份。`draft_id` 由 SQLite 自增，结果返回。

---

## 9. 工具 4：`render`

### 9.1 上下文装配

每个 draft 先建一份 `StoryBible`（总量控制在 ~6000 字）：

- meta：title/logline/premise/theme_line。
- 人物：name/role/description/want/need/wound/lie/arc/voice/verbal_tics/aliases；按 draft 中出场频率排序，次要人物可截断。
- 地点/物品/组织：name/description/importance。
- 关系：from/to/kind/label/status。
- 世界规则：statement/limits/cost。
- 主题：statement/motif。
- 情节线：name/premise/status。
- 伏笔：subject/kind/importance；回收信息只给“作者知道”的摘要，避免正文提前揭示。

每集再取 DB 切片：

- `facts_revealed`：`reader_reveal_beat_id` 在本集第一拍之前已揭示的 fact；带 reveal 集号。
- `facts_to_reveal`：本集计划揭示的 fact，按拍顺序列出；标注“本集要揭示，写作者知道但读者此刻还不知道”，防止旁白提前说破。
- `facts_pending`：`-1` 或晚于本集的 fact；只给 statement + 计划揭示集，标注“读者尚不知道”。
- `knowledge_at_start`：每个 `(fact, entity)` 取 `since_beat_id <= 本集第一拍` 的最新状态。
- `state_at_start`：每个 `(entity, field)` 取本集之前最后一次 state change；本集内的变化单列。
- `foreshadows_in_play`：本集前已埋、未收的伏笔；本集计划回收的单独标出。
- `relations_at_start`：start 已发生、end 未发生的关系。

滚动摘要：

- `story_so_far`：前面各集的 `episode_summary`，每集一行；上限 ~2000 字，超了从最早开始丢，开头写“更早前情从略”。
- 上一集结尾：最后 ~800 字，用于接语气/镜头。
- `episode_summary` 由 `render.episode` 同一次调用返回，不额外调 LLM；schema 要求 20–300 字，缺失或不合法进入修复轮，最终仍不合法则报错，不用 logline/cliffhanger 拼接兜底。
- 第 2 集起，`render.episode` 之后调用一次 `render.seam`：把上一集结尾与第一场正文交给编辑 prompt；判定重复时返回重写后的第一场，代码替换 `text_by_id[first_scene.id]`，再统一回写字数。

### 9.2 逐集生成

`render.episode` 输入 section：

```text
【用户要求】自由文本 prompt（体裁/风格/字数/评级等）
【故事圣经】…
【本集计划】第 N 集；logline/hook/cliffhanger；逐场 slugline/summary/POV/地点/拍
【DB 状态】已揭示事实、人物认知、状态、伏笔、关系
【前情】滚动摘要
【上一集结尾】…
【输出格式】严格 JSON
```

输出：

```json
{
  "scenes": [
    {"scene_id": 12, "text": "场景正文……"}
  ],
  "episode_summary": "100–200 字，供下一集滚动摘要使用"
}
```

校验：

- `scene_id` 必须恰好覆盖本集所有场，不能多、不能少、不能重复。
- `text` 非空；`episode_summary` 20–300 字。
- 缺场/多场：把缺失/多余 id 和错误附回，最多修复 2 次；仍失败抛 `RenderError`。
- 正文不写回 DB；只写文件、更新 `T3_2_scene.word_count`。

### 9.3 文件与字数

```text
out_dir/
  draft-0001/
    ep-01.md
    ep-02.md
    manifest.json
  draft-0002/
    ...
```

- 文件：`# 第{no}章 {title}`（`include_heading` 控制）+ 各场正文用 `scene_separator` 连接。
- 剧本体：prompt 要求每场自带 slugline；代码不重复插入，避免两套场景头。
- 字数：`count_units(text)` = CJK 字符数 + 拉丁词数；每场写回 `T3_2_scene.word_count`，触发器汇总到集/draft。
- `manifest.json`：

```json
{
  "draft_id": 1,
  "title": "…",
  "form": "script",
  "prompt_hash": "…",
  "prompt_versions": {"render.episode": 1},
  "model": "deepseek-chat",
  "generated_at": "…",
  "status": "ok",
  "episodes": [
    {"no": 1, "title": "…", "file": "ep-01.md", "words": 3120, "scenes": 6}
  ],
  "total_words": 3120,
  "seam_checks": [
    {"episode_no": 2, "duplicate": true, "status": "rewritten", "reason": "开头复述了上一集的候车室火炉"}
  ],
  "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "calls": 0}
}
```

### 9.4 多 draft、失败、重试

- `draft_ids` 去重保序；每个 draft 独立目录、独立 manifest。
- `fail_fast=False`（默认）：某个 draft 失败，标记 `failed/partial`，继续下一个；已完成的集保留，manifest 写 `partial`。
- `fail_fast=True`：第一个失败就抛。
- 重跑：`overwrite=False` 时目标目录已存在就报错；`overwrite=True` 只清理本工具生成的 `ep-*.md`/`manifest.json`。
- `target_words_per_episode` 是可选上限提示，不强制；prompt 里的字数要求仍由 LLM 读取。结果报告实际字数。
- `seam_check=True`（默认）：第 2 集起检查跨集开头重复；`render.seam` 失败只记 `seam_checks[].status=error`，不阻断正文。

---

## 10. 工具 5：模板与实例

### 10.1 模板 DB 的形状

不新增表/列；模板是**同 schema 的另一个 `.db`**，用 `T0_1_meta.kind='template'` 标识：

| 项 | 值 |
|---|---|
| `T0_1_meta.kind` | `template`（唯一的模板标记） |
| `T0_1_meta.title` | 留空字符串 |
| `T0_1_meta.logline` / `premise` | 留空（`NULL`） |
| `T0_1_meta.synopsis` / `theme_line` | 可留一句抽象概述 |
| `T0_1_meta.target_form` / `notes` | 留空 |
| 拍数 | 10–20 |
| 人物 | 3–12，固定功能位，每类可多个 |
| 非人物实体 | 3–8；至少 1 个地点；最多 1 个关键道具、1 个象征物 |
| 实体 `description` | 一律不写（人物与非人物都留空） |
| 世界规则 / 拍边 | 不写（0 行） |
| 关系 `label` / 情节线 `premise` / 主题 `statement` / 伏笔 `note` | 不写 |
| T3 | 空 |

**识别规则**：`instantiate_template` 打开 DB 后先读 `T0_1_meta.kind`，必须是 `template`；再校验形状（拍数、人物数、地点数、importance 区分度、T3 空）。文件名 `.template.db` 只是习惯，不参与识别；普通原型即使形状碰巧相似也不会被接受。

`T1_4_character_profile.role` 是自由字符串，代码不维护官方枚举。模板校验只要求 role 非空、每类不超过 `max_roles_per_type`；功能位名称由模板和模型自行命名，用来保留功能骨架，不参与硬编码分支。

非人物实体用 `T1_2_entity.kind` 的现有枚举；名字用抽象功能名，如“主场景”“对立空间”“关键道具”“象征物”“权力机构”；不写 `description`，用 `importance` 1–5 区分主次。

### 10.2 抽象：一次调用

输入 digest（不放原文/evidence）：

- meta：title/logline/premise/theme_line。
- 人物：name/role/importance/description/want/need/wound/lie/arc。
- 非人物实体：kind/name/description/importance（按 importance 取样）。
- 全部拍：ordinal/title/summary（截断 80 字）/function/value_from/value_to/emotion/tension/plotline/关键实体。
- 关系、情节线、主题、世界规则、关键事实/伏笔。

超过预算时：保留全部拍标题，截断摘要；低 importance 实体降采样。预计 ≤20k 字。

`template.abstract` 输出（只保留功能骨架）：

```json
{
  "meta": {"kind": "template", "language": "zh", "synopsis": "一句功能梗概", "theme_line": "一句功能性主题"},
  "characters": [
    {"key": "c1", "role": "主角位", "name": "主角位",
     "importance": 5}
  ],
  "entities": [
    {"key": "l1", "kind": "location", "name": "主场景", "importance": 4},
    {"key": "i1", "kind": "item", "name": "关键道具", "importance": 3}
  ],
  "relations": [
    {"from": "c1", "to": "c2", "kind": "对抗", "directed": true, "strength": 5}
  ],
  "plotlines": [
    {"key": "p1", "name": "主角的冲突", "kind": "main"}
  ],
  "beats": [
    {"key": "b1", "ordinal": 1, "title": "建立联结",
     "summary": "主角位想要……，被……挡住，结果……，价值从……翻到……",
     "function_tag": "铺垫", "goal": "……", "obstacle": "……", "outcome": "……",
     "value_from": "……", "value_to": "……", "tension": 3,
     "plotlines": ["p1"],
     "characters": [{"key": "c1", "role": "actor"}]}
  ],
  "foreshadows": [
    {"subject": "信物", "kind": "chekhov_gun", "importance": 2,
     "plant_beat": 2, "payoff_beat": 9}
  ],
  "themes": [{"name": "距离"}, {"name": "成长"}]
}
```

- 只选 10–20 个关键拍；每拍必须是功能节拍，不是剧情复述。例：`建立联结` / `越界` / `受阻` / `分离` / `重逢` / `决裂` / `领悟` / `选择`。
- `title` 2–8 字；`summary` 一句，只写“想要 → 阻碍 → 结果 → 价值翻转”。不写具体人物、地点、物件、交通工具、天气、职业、年龄、次数、时间跨度。
- 情节也抽象：`买车` → “获取一个象征身份/自由的核心资源”；保留价值翻转和因果，不保留具体事件。
- `meta` 不写 `title` / `logline` / `premise`；`synopsis` / `theme_line` 只留抽象单句。
- 非人物实体 3–8 个；全部实体不写 `description`；`importance` 至少出现 3 种取值，区分主次。
- 关系不写 `label`；情节线不写 `premise`；伏笔不写 `note`；主题只写 `name`。
- 不输出 `edges` 与 `world_rules`。
- 拍上的 `characters` 每项必须是对象 `{"key": "...", "role": "actor|witness|mentioned"}`，落 `T2_2_beat_entity`。不写 location/pov，保持模板抽象。
- `characters` 与非人物 `entities` 都落 `T1_2_entity`；`characters` 额外写 `T1_4_character_profile.role`。拍上的 key 可以引用两者。

### 10.3 抽象校验

1. JSON schema；`min_beats <= len(beats) <= max_beats`。
2. 人物 3–12；每个 role 非空、自由命名；每类 ≤ `max_roles_per_type`；名字唯一。
3. 非人物实体 3–8，至少 1 个 location；名字唯一；全部实体（含人物）的 `description` 必须为空；全部实体的 `importance` 至少 3 种取值，人物之间至少 2 种。
4. beat ordinal 连续 `1..N`；`plotlines`/`entities` 引用存在；不写拍边（0 行）。
5. 伏笔：`plant_beat` 必须存在；`payoff_beat` 晚于埋设；同一伏笔最多一埋一收；不写 `note`。
6. 泄漏：
   - 建 `SourceLexicon`：源 DB 的实体名/别名、书名、章标题、情节线/世界规则名。
   - 模板人物名/实体名命中 → `TemplateLeakageError`。
   - beat 标题/摘要命中角色名/书名/具体事物名（道具、事件、组织、概念等）→ 错误；命中地点名 → `Warning`（“房间”“车站”这类通用词可能是合法舞台）。
   - 输出里出现 `evidence`/原文引文 → 错误。
7. 修复：把错误列表附回，最多 2 次；仍失败不落库。

落库：临时 DB + schema，写 T0/T1/T2，T3 空；`T0_1_meta.kind='template'`，`title=''`，`logline`/`premise` 留空；不写 `world_rule`、`beat_edge`、`relation.label`、`plotline.premise`、`theme.statement`、`foreshadow.note`、`foreshadow_beat.meaning`；`PRAGMA` 检查；原子替换。

### 10.4 实例化：生成 + 诊断 + 结构补全

输入：模板 digest（meta/角色/实体/关系/情节线/10–20 拍/伏笔/主题）+ 用户 prompt。

**第一步 `template.instantiate`**：输出完整新原型，字段与 `CanonicalPrototype` 同形；用 key 引用，ordinal 连续。输出 schema 要求同时给出：

- `meta`（v21 只写 kind/language，title 可选）、`timelines`（含 `kind/description`）、`characters`（含 occupation/identity/true_identity/appearance/voice/verbal_tics/backstory）、`entities`（location/faction 含 `profile`）、`aliases`、`relations`（含 `directed/description`）、`relation_beats`（含 `publicity`，默认 public）、`alias_beats`；
- `plotlines`、`beats`（含 `timeline/location/pov/characters/plotlines[].description` 与 `function_tag/goal/obstacle/outcome/value_from/value_to/emotion/tension`）、`edges`（含 `description`）、`foreshadows`（含 `emphasize_beats`，总数 ≤ 拍数 1/3；可给 `plant_meaning/payoff_meaning`）、`facts`、`knowledge`（含 `learned_from`）、`state_changes`、`world_rules`（含 cost/limits/exceptions/enforcement/description）、`themes`（含 motif/description）。

结构可调：可增删拍、改关系、改结局；模板是参考，不是模具。保留核心功能位与关键转折，具体化人物/地点/物品/事件；不得使用模板占位名。

**第二步 `template.diagnose`（默认开启）**：把第一步输出连同模板 digest 交回模型，做一次全稿诊断/改写，重点检查：

- 每一拍是否真落在某条时间线、某个地点、某个人物视角；地点/时间/人物是否与世界规则和前后拍一致；
- 伏笔是否有 planted → emphasized（可多条）→ paid 的节奏，强调是否服务于升级而非重复；总数是否 ≤ 拍数 1/3；
- relation_beat / alias_beat 是否覆盖关系的开始、变化、结束和称呼的变更；
- fact / knowledge / state_change 是否锚定在具体拍，读者揭示拍是否合理；
- 是否残留模板占位名、空档案、空 meaning。

诊断调用失败（网络/JSON/schema）不丢弃第一步：记录 `template.diagnose` warning，继续用第一步输出。

**第三步结构补全 `enrich_prototype`（默认开启）**：只把拍文本里已经出现的实体名链接到 `beat_entity`，并按出现频率计算人物 importance；不生成任何情节、场景、人物、关系或说明文字。缺失的富字段由模型提供，校验层拒绝空值。

转换层只做结构归一：`fact_key`/`relation_key`/`about` 数组等别名按同义字段读取；`reveal_beat`/`payoff_beat` 允许整数；拍里的 `陈屿（写信时）` 去掉括号。`kind/state/field` 必须使用 schema 枚举；引用不到的实体、关系、事实直接报错，不补造对象。落库前仍由 `InstanceValidator` 兜底。

落库前还会补齐并校验五类“看起来有列、实际为空”的字段：

- `T2_1_beat`：`function_tag`、`goal`、`obstacle`、`outcome`、`value_from`、`value_to` 不得为空；`emotion`/`tension` 必须随故事弧变化（前段低、中段升、约 3/4 处高潮、收尾回落）。这些字段全部由模板任务模型给出；代码只做结构校验，不在模板任务里补写任何情节、场景或人物描述。缺失或过于平直的输出会被校验拒绝并触发重试。
- `T1_2_entity.importance`：全部实体使用 1–5 档；人物按在拍中的出现频率分层，出现最多的人物为 5，其余频率 ≥60% 为 4、≥40% 为 3、≥20% 为 2、其余为 1，不再按 `role` 名称赋值。非人物实体按叙事重量取 1–5。
- `T2_6_knowledge.learned_from`：写“第 N 拍「标题」里得知/起疑：……”或“第 N 拍之前尚未得知”，转换层优先用模型给出的来源。
- `T2_8_foreshadow_beat.meaning`：非 template 必填，只写这一拍对伏笔做了什么（首次出现/再次点出/回收/推翻），不复制 `T2_4_foreshadow.note` 的整段描述。
- `T2_9_relation_beat.publicity`：`public/secret/rumored`，默认 `public`；`T1_7_relation` 不再存 publicity。

校验：`PrototypeValidator` + `InstanceValidator`（模板占位名泄漏、空实体、拍数 5–120、所有引用可解析）；服务层还会检查富字段覆盖（时间线≥2、每拍有 timeline/location/pov、beat_entity≥拍数、事实/认知/状态/关系/称呼事件下限、伏笔≤1/3、至少一条 emphasized、beat_plotline.meaning 非空）和上列五类质量字段（工艺字段无空值、emotion/tension 有区分、learned_from 无空值、伏笔事件意义不复述 note、人物 importance 至少三档且出现 5 档、关系事件 publicity 必填且必须是 public/secret/rumored）。落库同 6.6，原子新建；模板 DB 不动。

### 10.5 与其它工具的关系

- `arrange` / `render` **不识别模板**：它们把模板 DB 当普通原型处理；因为模板没有 T3，`render` 会因没有 draft 而失败。必须先 `instantiate_template`，再把实例化后的原型交给 `arrange`/`render`。
- 模板用 `T0_1_meta.kind='template'` 标识，但仍是**独立的 `.db`**；同一原型可以有多份模板。
- `abstract_template` 不修改源 DB；`instantiate_template` 不修改模板 DB。

---

## 11. 包布局与模块职责

```text
src/storydb/
  __init__.py            # 只 re-export 八个函数、结果/错误类型
  api.py                 # 八个公共函数；依赖装配；不写 SQL/prompt
  errors.py
  types.py               # 公共结果/选项 + 领域 dataclass
  config.py              # 配置发现/深合并/JSON Schema 校验；不读密钥日志
  config.schema.json     # 外置配置的结构约束
  config.default.json    # 包内默认；不含密钥
  llm/
    __init__.py          # LLM Protocol + get_default_llm
    deepseek.py          # urllib 适配器；重试/JSON mode/usage
    cache.py             # CachingLLM
    fake.py              # FakeLLM（测试）
  prompts/
    __init__.py          # PromptRegistry
    registry.py
    context.py           # user message 装配
    tasks/…              # system.md + output.schema.json + examples.json
  source/
    __init__.py          # read_source()
    model.py             # SourceBook/SourceChapter/BeatSourceSpan
    read.py              # txt/epub 读取
    segment.py           # 卷/章/段
    locate.py            # evidence → offset
  db/
    __init__.py          # StoryDB
    schema.sql           # 唯一的 schema 源
    database.py          # 连接/事务/schema 资源
    persist.py           # T0/T1/T2/T3 落库
  extract/
    __init__.py          # ExtractionPipeline + refine()
    model.py             # Prototype/Beat/...
    runner.py            # TaskRunner + JSON 修复
    pipeline.py          # 六段编排
  video/
    __init__.py          # build_video_story / prototype
    pipeline.py          # P0–P9 + refine + persist + shot 写入
    prototype.py         # 视频实体图 → Prototype/ScenePlan
    semantics.py         # 视频实体/场/拍 prompt
    write.py             # 镜头/场/拍/实体 SQL（persist 之外）
  arrangement/
    __init__.py
    load.py              # PrototypeSnapshot
    service.py           # arrange()
  render/
    __init__.py
    text.py              # count_units()
    context.py           # StoryBible + 本集切片
    service.py           # render()
  template/
    __init__.py          # abstract_template()/instantiate_template()
    digest.py
    convert.py
    validate.py
    service.py
    abstract.py
    instantiate.py
    validate.py
  mcp/
    __init__.py
    server.py            # 可选；import mcp 延迟到函数内
  serve/
    __init__.py          # 只导出 observe，保证核心库不因 serve 而依赖 starlette
    observe.py           # 进度/取消 sink（模块级，跨线程可见）
    app.py               # /api 与 /mcp 同端口装配（Mount("/") + 父 lifespan）
    auth.py              # Bearer 鉴权中间件，失败 403
    http.py              # /api/health、/api/shutdown、/api/events
    sse.py               # SSE 事件流（作业事件在票 03 接入）
    health.py            # 依赖与密钥自检
    state.py             # serve.json（0600）与单实例锁
    daemon.py            # 进程主体：uvicorn、就绪广播、stdin EOF 看门狗
    __main__.py          # python -m storydb.serve
```

依赖方向：

```text
api → extract / arrange / render / template → db / prompts / llm / source → types / errors
mcp → api
serve → api / mcp / db
extract → serve.observe（只发事件，不依赖 serve 的其余部分）
```

- 不允许反向 import；`db` 不 import `extract`；`prompts` 不 import 领域模块。
- `api.py` 只做参数校验、默认依赖构造、调用领域模块、组装结果；不写 SQL，不拼 prompt。
- SQLite 只有 `StoryDB` 一个适配器，不再抽象 repository；LLM 有 DeepSeek/Fake 两个适配器，是真实 seam；source 有 txt/epub 两个适配器，是真实 seam。
- 每个子包对外只暴露一个入口（`build_prototype`、`arrange`、`render`、`abstract_template` 等），内部 helper 用下划线或留在子包内。

### 11.1 `pyproject.toml` 调整

```toml
[project]
dependencies = ["jsonschema>=4.18"]

[project.optional-dependencies]
mcp = ["mcp>=1.0,<2"]
dev = ["pytest>=8", "pytest-cov", "ruff", "mypy"]

[tool.setuptools.packages.find]
where = ["src"]

[tool.setuptools.package-data]
storydb = [
  "db/schema.sql",
  "config.schema.json",
  "config.default.json",
  "prompts/tasks/**/*.md",
  "prompts/tasks/**/*.json",
]
```

- 删除 `[project.scripts] storydb = "storydb.cli:main"`。
- 版本升到 `0.3.0`（重写期）；API 稳定后再谈 1.0。
- 包内 `src/storydb/db/schema.sql` 是唯一 schema 源；不再保留根目录副本。

---

## 12. 测试策略

### 12.1 单元

- 分段：卷/章识别、超长章切段、offset 正确。
- `locate()`：精确、多处、前缀截断、找不到。
- 校验器：枚举、范围、外键、拍 ordinal 连续、伏笔/关系基数、模板形状。
- 场景：story 模式三字段必填并落库；缺字段/非法枚举走修复轮，最终报错。
- prompt：front matter、schema 根 object、examples 通过 schema、覆盖优先级、版本锁定。
- 配置：发现链/深合并、显式路径、`STORYDB_CONFIG`、环境变量覆盖、`${VAR}`、profile/tier 不存在、schema 非法、`api_key` 在 `repr`/异常中被脱敏。
- 缓存 key、usage 聚合、原子写失败回滚。
- 字数：CJK/拉丁混排、空文本。

### 12.2 FakeLLM 契约测试

每个 task 至少两个用例：合法输出、非法输出后修复成功/失败。`FakeLLM` 按 task 名排队返回，并记录收到的 user message/schema，断言：

- 该 task 的 system prompt 版本正确。
- 修复请求包含错误列表，不重发整本原文。
- 非法枚举/未知 key 不会被静默接受。

### 12.3 端到端（临时目录 + FakeLLM）

- 3 章 fixture，6 拍、4 人物、2 地点、1 情节线、1 伏笔。
- `build_prototype`：T1/T2 行数、FK、ordinal、伏笔一埋一收。
- `build_story`：章→集、拍→场、scene_entity、word_count 汇总。
- `arrange`：全局计划 + 逐场；丢拍/重复/漏拍三种分支；报告只含 plan/dropped，不生成建议；一个 beat 只进一场。
- `render`：2 集/4 场；文件存在；manifest 字数与 DB 一致；多 draft 分目录。
- `abstract_template`：10–20 拍、自由功能位 role、`kind=template` 标识、泄漏检查。
- `instantiate_template`：新 DB 可被 `arrange` 读取；模板不被修改；富字段（timeline/档案/称呼/关系事件/事实/认知/状态/伏笔强调）齐全；`template.diagnose` 失败时保留第一步输出并记 warning。

### 12.4 兼容性

- 打开现有 example DB（只读）：允许旧 `user_version`、必需表存在、`digest` 不崩。
- 旧 v13–v19 DB 只读可打开；写模式打开 v13–v17 时自动迁移，v18–v19 用 `migrate_db()` 显式迁移（复制到临时库、校验外键后原子替换）。
- 包内 schema 是唯一源，测试直接校验资源内容。
- 旧 `tests/test_cli.py`、`test_core.py` 已删除；`test_schema.py` 保留 schema/seed 校验；新增六函数与流水线测试。

### 12.5 Prompt 黄金测试

- 每个 task 目录必须三件套齐全；`task` 与目录一致；`version` 递增。
- `examples.json` 的 output 全部通过 schema。
- 对关键 task（`link.causality`、`template.abstract`、`template.instantiate`、`template.diagnose`）保留 1–2 个黄金输入/输出，防止 prompt 改动无声漂移。

---

## 13. 迁移与实施切片

### 13.1 文件处置

| 现有 | 处置 |
|---|---|
| `src/storydb/core.py` | 已删除；逻辑按 stage 搬进 `extract/`、`arrange/`、`render/` |
| `src/storydb/cli.py` | 已删除；不保留 console script |
| `skills/` | 已删除；由工具集上级拥有 |
| `src/storydb/corpus.py` | 保留为 EPUB 解析内部工具；已移除 `paths` 依赖 |
| `src/storydb/ingest.py` | 已删除；批量拆书由上层循环调 `build_prototype` |
| `src/storydb/paths.py` | 已删除；由 `config.py` + 显式路径替代 |
| `src/storydb/payoff.py` | 已删除 |
| `src/storydb/db/schema.sql` | v21 唯一 schema 源；v18 结构 + v19 T2_2/T3_3/T3_2/v_scene_cast + v20 描述字段与 meta 精简 + v21 镜头表 |
| `docs/00`、`05`、`07`、`08`、`09`、`10` | 已删除；当前设计文档为 `docs/11-toolkit-architecture.md` |
| `tests/test_cli.py`、`test_core.py` | 已删除 |
| `tests/test_corpus.py` | 保留；覆盖 EPUB 解析 |

### 13.2 分阶段 tickets

按 tracer bullet 顺序；每个 ticket 自带测试，完成后可独立 review。

| # | 交付 | 阻塞于 | 验收 |
|---|---|---|---|
| T1 | 包骨架、`types/errors/config`、外置 JSON 配置 + schema、`LLM` Protocol + FakeLLM、PromptRegistry | 无 | 六个空函数可 import；配置发现/合并/脱敏测试通过；prompt 加载/覆盖/版本测试通过 |
| T2 | `source/` 读取/分段/定位、`db/` schema 资源 + open/create | T1 | 3 章 fixture 解析正确；现有 DB 可只读打开 |
| T3 | 六段抽取 + persist + 工具 1 `build_story`（首个垂直切片） | T2 | `build_story` 端到端产出合法 T1/T2/T3；章→集、拍→场、字数/实体正确；原子写 |
| T4 | 工具 2 `build_prototype` 复用 T3 流水线，不写 T3 | T3 | 同一 source 的 T1/T2 与 build_story 一致；T3 为空 |
| T5 | 工具 3 `arrange`：plan + greedy scenes + T3 persist | T4 | 覆盖/丢拍/重复三类测试；一拍一场；不生成建议 |
| T6 | 工具 4 `render`：bible/slice/episode/output/manifest | T5 | 多集多场文件、字数回写、多 draft |
| T7 | 工具 5 `abstract_template` + 形状校验 + 泄漏检查 | T6 | 10–20 拍、自由功能位 role、`kind=template`；无泄漏 |
| T8 | 工具 5 `instantiate_template` + 形状/占位名校验 | T7 | 新原型可被 arrange；模板不变 |
| T9 | MCP 适配、打包、文档、legacy 清理、兼容测试 | T1–T8 | 已完成：MCP/打包/文档/legacy 清理；106 tests OK |

顺序固定为 T1→T2→T3→T4→T5→T6→T7→T8→T9：先 `build_story`，再复用其抽取代码做 `build_prototype`，再 `arrange`、`render`，最后模板。

### 13.3 迁移顺序建议

1. 先打 tag `v0.2.0-demo`，保留旧实现可回退。
2. T1/T2 先落地，保证新包可安装、可测试；配置读取在 T1 就打通。
3. 用一本短篇（3–5 章）做 T3 的端到端 fixture，先把 `build_story` 跑通；再接长篇。
4. T4 复用 T3 的抽取流水线做 `build_prototype`，用同一 fixture 对照 T1/T2。
5. T5/T6 打通 `arrange`/`render`；此时工具 1/2/3/4 已可用。
6. 最后做 T7/T8 模板能力；模板依赖稳定的原型校验器。
7. T9 删除 `core.py`、`cli.py`、`skills/` 等旧文件，并验证 wheel 与 MCP。

---

## 14. 风险与开放问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| 多 pass 调用成本/延迟上升 | 拆书变慢、费用增加 | 缓存、按章并行（后续）、窗口批处理；结果里给 usage |
| 拍联系窗口切断跨窗因果 | 长线因果缺失 | 全局 judge 补跨窗边；窗口重叠；结果警告边密度 |
| 工具 3 自由 prompt 的集数/字数无法硬校验 | 产出不符合用户口头规格 | 计划里返回实际集数；结果报告；后续可加可选结构化 hint，但不进 v1 |
| 逐场贪心导致场过长/过短 | 节奏不均 | `max_scenes_per_episode`、后续按目标时长调 |
| 模板 10–20 拍丢失支线 | 模板过于骨架 | 用户已选此粒度；抽象时保留情节线字段，实例化可加回 |
| 单次实例化输出超 max_tokens | 截断/失败 | 12k 输出预算 + 修复重试；仍失败则报错，不静默截断 |
| structure 输出超 max_tokens | JSON 截断，且被误报为缺逗号 | 分段预算按 `extract.structure` 的 max_tokens 收紧并记警告；`finish_reason=length` 直接报“输出被截断”；修复轮仍失败则报错 |
| 滚动摘要漂移 | 长篇前后不一致 | DB 切片优先于摘要；上一集结尾原文；后续可加状态账本 |
| 模板被误判/误用 | 普通原型被当成模板 | `instantiate_template` 先校验 `T0_1_meta.kind=template`，再校验形状；错误信息列出哪条不满足 |
| JSON 配置泄露密钥 | `api_key` 被提交到仓库/日志 | 默认走环境变量；`.gitignore` 项目配置；POSIX 权限 Warning；`repr`/异常脱敏 |
| 旧 DB 数据稀疏 | 工具 3/4 读不到足够链接 | 只读兼容；缺字段走 Warning，不假装完整 |
| `T3_3_scene_beat` 的 `(scene_id, beat_id)` 主键 | 同一场不能重复同一拍 | 工具 3 合场；需要拆拍先改原型 |
| 模板泄漏检查误报通用词 | 抽象被错误拒绝 | 角色名/书名/具体事物名硬失败；地点名仅警告；不设通用词 allowlist |

仍然开放、但不阻塞架构评审的点：

- 拍联系窗口大小（120）与边密度上限，需要用真实长篇调。
- 模板泄漏 allowlist 目前内置亲属称呼等通用词，仍可用真实模板样本扩充。
- `render` 的 `target_words_per_episode` 是否需要从 prompt 解析，还是只做提示；v1 只做提示。
- ~~MCP 的 progress/cancel 是否需要；v1 同步。~~ 已定：领域函数保持同步；进度/取消由 `storydb/serve` 的作业层提供（`serve/observe.py` 模块级 sink + 可杀 worker 子进程），MCP 写工具在 60s 工具上限内用 `job_id` + 可选 `wait_seconds` 暴露。见 3.7/3.8 与 `docs/adr/0001-serve-protocol-adapter.md`。
- 是否允许 `arrange` 接 `parent_draft_id` 做“改编自某 draft”；v1 留空。
- `arrange` 不识别模板；调用方应只把实例化后的原型交给 `arrange`。v1 不检测、不警告。

---

## 15. 决策记录

| # | 决策 | 选择 | 理由 |
|---|---|---|---|
| 1 | 调用方 | 纯 Python 库 + 薄 MCP | 协议不进入领域代码；上层可组合 |
| 2 | 层的物理形态 | 一个故事一个 DB | 原型/编排同库，多 draft；逻辑隔离 |
| 3 | 工具 1 编排 | 忠实映射，不调 LLM | 拆书不是改编；工具 3 才是重排入口 |
| 4 | 模板载体 | 同 schema 的另一个 DB | 不加表/列；现有 DB 可读 |
| 5 | 模板抽象范围 | 连情节一起抽象 | `买车`→“获取象征身份的核心资源” |
| 6 | 模板结构 | 10–20 个关键抽象拍 | beat sheet 骨架，不是稀疏副本 |
| 7 | 模板角色 | 自由功能位，每类可多个 | 保留人物关系张力，不保留具体人设 |
| 8 | 模板非人物 | 抽象地点/道具/组织 | 保留舞台与权力结构 |
| 9 | 模板抽象调用 | 一次调用 | digest + 单次输出，控制成本 |
| 10 | 实例化 | 单次调用，结构可调 | 模板是参考，不是模具 |
| 11 | 拆书 | 六段多 pass | 结构/语义/联系分离，prompt 更小更稳 |
| 12 | 拍联系 | 所有 beat↔对象关系集中处理 | 先定位 evidence，LLM 只判语义 |
| 13 | 工具 3 | 全局分集 + 逐场贪心 | 集级覆盖可控，场内可适应前场 |
| 14 | 丢拍 | 允许，必须给原因；增删拍只建议 | 不静默改原型；报告可执行 |
| 15 | 工具 4 | 每集一个 `.md`，按 draft 分目录 | 可读、可增量、正文不入库 |
| 16 | 连续性 | DB 切片 + 滚动摘要 | 不新增状态表；事实/认知有据可查 |
| 17 | 公共 API | 八个函数 | 工具 5 两个方向；MCP 同名 |
| 18 | 重构 | 干净重写，旧 CLI/skills 已删除 | 消除单体与 skill 耦合 |
| 19 | Schema | v18：在 v17 基础上给 `T0_1_meta.kind` 增加 `template`；其余同 v17（T1 重编号、删 archetype/status、relation.publicity 下沉 T2_9、plotline 删 status/note、foreshadow importance、draft duration、保留 draft_id） | 支持多 draft、关系公开程度随时间变化、时长只对剧本有意义；模板用 `kind` 标识，仍不加表/列 |
| 20 | 依赖 | 不限制；核心用 `jsonschema`，MCP 可选 | 校验可靠；不把 MCP 拖进核心 |
| 21 | 模型配置 | 外置 JSON，profile + tier，逐层合并 | 接入点/密钥/等级可换；代码不写死 |
| 22 | 实施顺序 | build_story → build_prototype → arrange → render → 模板 | 先打通最长链路，再复用抽取代码 |

---

## 16. 评审状态与下一步

已确认（m00307）：

1. **六段流水线的字段边界**：结构 pass 只产实体/关系/情节线/拍，语义 pass 只产事实/规则/主题/伏笔本体，所有拍锚点集中在拍联系 pass。
2. **模板用 `T0_1_meta.kind=template` 标识**：仍是同 schema 的另一个 DB；`instantiate_template` 先读 `kind` 再校验形状，不读 `notes`/`target_form`，不加表/列。
3. **工具 1 的“同进程保留章→拍映射”**：`build_story` 不拆成两次公共调用，因此不能先 `build_prototype` 再忠实编排。

本轮新增，待评审：

4. **3.5 的外置 JSON 配置**：发现链/深合并、`profile + tier`、密钥优先级、`api_key` 直写与脱敏。
5. **13.2 的实施顺序**：T1→T9，先 `build_story`，再 `build_prototype`，再 `arrange`/`render`，最后模板。

确认后从 T1 开始；若配置设计要改，先改本文 3.5 再动代码。
