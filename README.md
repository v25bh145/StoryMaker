<p align="center">
  <strong>简体中文</strong> &nbsp; <a href="README.en.md">English</a>
</p>

<p align="center">
  <img src="docs/assets/readme/hero-zh.png" alt="StoryMaker：带着前情，继续写" width="880">
</p>

<p align="center">
  <img alt="macOS / Windows" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-1B1916?style=flat-square">
  <img alt="本地故事库" src="https://img.shields.io/badge/storage-local%20.db-2F6B55?style=flat-square">
  <img alt="AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-C47455?style=flat-square">
</p>

StoryMaker 是一个桌面写作工具，用来写小说和剧本。人物、事件、关系、伏笔这些故事里的东西，它都存进一个本地故事库。让 AI 写下一场时，先把这场相关的记录找出来，再交给它。

写长篇，人物和线索比句子更难记。前面谁知道了真相，这条伏笔埋在哪一拍，那只怀表第一次出现在哪一场。StoryMaker 把这些从脑子里搬到库里，让 AI 每次都带着前情工作。

它适合愿意一点点攒故事的人。想让模型一口气写完，你会嫌它确认步骤多。

## 它是怎么工作的

首次启动时，可以在教程首页观看 36 秒实机截图演示，按入门、进阶和技巧筛选教程，也可以直接查阅文档。正文、图谱和助手教程提供独立的练习库。选择新文件名保存后即可在真实界面练习。再次从「帮助 → 教程」打开时，会回到上次阅读的文档。点「分步向导」可从上次的步骤继续。

新打开的页面会作为标签加入当前组。拖出标签可以另开一组。在「设置 → 外观」中可以搜索本机字体，分别设置全局默认字体、编辑器字体和字号。输入名称后用方向键选择，回车确认，Esc 取消。编辑器设置同时用于正文、文本与 Markdown。留空保留各自默认样式。

每个故事都是一个本地 SQLite 库。库里是一条条能互相引用的记录：人物、拍、关系、事实、谁知道什么、伏笔、时间线、场景、镜头。

「拍」是一场戏里让局面发生变化的行动。谁想要什么，遇到什么阻碍，最后局面变成什么样，都记在一拍里。

写下一场时，StoryMaker 顺着这些关系找出相关的记录，连同你的提示一起交给模型。模型给的是建议，开场、拍和编排由你挑，确认之后才写进库。

## 从一个点子开始

新建故事库时选「从一句话创建」，写一句能起冲突的话：

> 中秋家宴上，婆婆当众让新婚儿媳交出家里的账本。

选一个写作技能，比如短剧，然后选择开场数量。默认生成三个，最多可选十六个。每个方案包含可编辑的故事标题、Markdown 开场正文和按类型分组的节点与关联。选中一个方案，核对后再存进库。

技能是可选的 `.md` 或 `.txt` 提示文件，最多同时选 8 个。没有技能也能生成。切换建库方式后，回到「从一句话创建」可以继续编辑已有方案。

<p align="center">
  <img src="docs/assets/readme/seed.png" alt="从一句话生成三个开场，选中其中一个继续编辑标题、摘要和人物" width="720"><br>
  <sub>三个开场，挑一个继续改。标题、摘要和人物已经填好。</sub>
</p>

### 已有稿子

新建时选「导入文本」，支持 `txt`、`md` 和 EPUB。StoryMaker 会读人物、事件、关系、时间线和伏笔，整理成同一套记录。剧本也能这样进来。

视频走「导入视频」：先切镜、抽关键帧、读字幕和画面，再排成场景、拍和镜头。需要配一个能看图的视觉模型，耗时比文本长不少。

## 按章写作

打开故事库后，在「正文」填写稿件标题和章节标题即可开始写作。选中文字可以加批注、关联节点或请创作助手修改。助手会收到本章原文、增量修改和所选节点上下文。采纳建议后，改动保存在工作空间。

点击「整理入库」查看正文增量。选择「分析入库内容」可结合上下文和技能，自动整理场、镜头和其他故事节点与关联。核对建议后点击「确认并写入」，正文、批注和勾选的改动会一起保存。选择「不分析直接写入」会按当前编排保存正文和批注，新章会自动建立首场。「设置 → 快捷键」可调整正文快捷键。

## 写乱了，就打开图谱

整本书的人物和事件是一张网。搜一个名字，按节点类型筛选，或者重新布局，先把眼下要写的那一段看清楚。

点开一个人物，可以只看他周围一层或两层的关联。两条记录说的是同一件事，拖到一起，对一下要保留的字段，再合并。确认之前不会动库。

<p align="center">
  <img src="docs/assets/readme/graph.png" alt="从 Alice 出发的两层关联图谱，节点旁浮出记录摘要" width="880"><br>
  <sub>从 Alice 出发的两层关联。点一个节点，会浮出这条记录的摘要。</sub>
</p>

## 改一拍，先看变更

想重写一拍，把这一拍要发生什么写进摘要，点「分析摘要」。StoryMaker 会生成一份变更预览：在预览里对照原文和建议，逐项勾选后再写入。和已有事实、人物已知的信息冲突的地方，会单独列出来。

选中摘要里的文字，右键添加批注。也可以批注整个节点或一个栏目，再到侧栏「批注」搜索和定位。

打开侧栏的「创作助手」，输入 `/` 引用角色、情节或批注。选择「仅回答」可以先讨论写法，使用「自动」可以根据要求生成回复或变更预览。核对后，点击「确认并写入」应用选中的改动。

<p align="center">
  <img src="docs/assets/readme/preview.png" alt="变更预览将原摘要与建议放在同一项中，并显示应用变更按钮" width="880"><br>
  <sub>逐项对照原文和建议，可以只应用其中几项。</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/assistant.png" alt="创作助手引用怀表批注并选择仅回答" width="880"><br>
  <sub>输入斜杠引用批注，选「仅回答」讨论这一拍的写法。</sub>
</p>

## 到分镜，排轨道

导入视频后，可以打开「轨道」：拍、场景、镜头沿时间排开。拖动镜头换位置，拉长镜头改时长，关联的场景和拍跟着更新。

比如白兔掏出怀表的镜头，多留两秒，观众才看得见这个线索。改完点保存，轨道和详情页用的是同一份时间。

<p align="center">
  <img src="docs/assets/readme/tracks.gif" alt="在轨道上拖动镜头并调整时长，关联场景和详情同步更新" width="880"><br>
  <sub>拖一下镜头边缘，起点、终点和关联场次一起变。</sub>
</p>

## 一份故事，两种讲法

同一份故事能排成小说，也能排成短剧。小说按章和场景，短剧按集、场景和镜头。两份编排都留在库里，作为不同稿件，可以来回比较。

选一份渲染成 Markdown，场次和段落都在，接着改就行。

<p align="center">
  <img src="docs/assets/readme/arrange.png" alt="编排任务：选择短剧体裁并填写编排意图" width="820"><br>
  <sub>选体裁，写一句编排意图，剩下的交给任务。</sub>
</p>

## 把写法留给下一个故事

写完一部作品，可以把它抽成叙事模板。模板里不保留具体人物，只保留结构：一个陌生信号怎样引出行动，行动怎样改变人物所处的局面。

带着新的设想从模板建库，用同一套写法试另一个故事。演示里用《爱丽丝梦游仙境》抽出的结构，写了一个午夜车站的故事。

<p align="center">
  <img src="docs/assets/readme/template.png" alt="从爱丽丝故事抽出的结构模板，节点包括关键道具、引路者、目标空间" width="760"><br>
  <sub>结构模板里的节点是「关键道具」「引路者」「目标空间」这类位置。</sub>
</p>

## 安装

安装包在 [Releases](https://github.com/v25bh145/StoryMaker/releases)。目前打包了两个平台：

| 平台 | 文件 |
| --- | --- |
| macOS（Apple Silicon） | `StoryMaker-<版本>-arm64.dmg` |
| Windows x64 | `StoryMaker-Setup-<版本>-x64.exe` |

macOS 版只支持 Apple Silicon（M1 及以后），Intel Mac 暂时没有打包。Releases 里还没有对应平台的包时，用下面的源码方式启动。

第一次打开，先配置模型：

1. 打开设置（macOS 按 `⌘,`；Windows 打开「文件 → 设置…」），进入「系统」，找到「故事设置」。
2. 填一个 LLM 的 API Key。DeepSeek、OpenAI、智谱 GLM、阿里云百炼都行，也可以选择「自定义 API」。输入兼容接口地址和密钥后，点击「获取模型」，在「模型」下拉菜单里选择，也可以选「手动填写模型名称」。如果服务没有返回列表，直接在「模型名称」里输入。自定义模型的上下文窗口和最大输出 token 可以按接口规格填写。
3. 要导入视频，再配一个视觉模型（VLM）。
4. 按 `⌘⇧N`（Windows `Ctrl+Shift+N`）新建故事库，选一个入口。

没有 Key 也能先建空白库、手动加记录、看图谱。AI 生成、导入、改稿和编排需要模型。

<p align="center">
  <img src="docs/assets/readme/model-select.png" alt="自定义 API 获取模型后，在模型下拉菜单中选择" width="720">
</p>

首次打开时，界面会根据系统语言选择中文或英文。之后可在「设置 → 系统」更改语言和任务通知，在「外观」更改主题。故事任务会显示状态和当前步骤，点击「在任务管理中查看」可打开对应任务。

<details>
<summary>从源码启动</summary>

需要 Node 20+、pnpm 和 Python 3.11+。

```bash
git clone https://github.com/v25bh145/StoryMaker.git
cd StoryMaker
pnpm install
pnpm run build

python3 -m venv plugins/story/storydb/.venv
plugins/story/storydb/.venv/bin/python -m pip install -e './plugins/story/storydb[serve,video,dev]'
export STORYMAKER_STORY_PYTHON="$PWD/plugins/story/storydb/.venv/bin/python"

pnpm start
```

Windows PowerShell 把虚拟环境部分换成：

```powershell
python -m venv plugins\story\storydb\.venv
plugins\story\storydb\.venv\Scripts\python.exe -m pip install -e "./plugins/story/storydb[serve,video,dev]"
$env:STORYMAKER_STORY_PYTHON = "$PWD\plugins\story\storydb\.venv\Scripts\python.exe"
pnpm start
```

</details>

## 数据与隐私

故事库是一个本地 SQLite 文件（`.db`）。StoryMaker 没有账号，没有云同步，也不会把库上传到某个服务器。

调用模型时，本次选中的上下文会发给你配置的服务商。Key 存在本机设置里，请求直接发给你选的服务商。复制 `.db` 会带走已入库的正文和批注。未入库正文、待提交的批注和双向引用保存在本机工作空间中，请在换电脑前先整理入库。双向引用仅保留在原工作空间。

旧版本的库打开时会提示迁移。升级前会在原目录生成带旧版本号的 .backup 文件，校验成功才开始迁移。需要恢复时先关闭故事库，把备份复制到新位置并改用 .db 后缀。

导入视频时，帧提取和字幕识别在本机完成；发给视觉模型的是选中的关键帧和文本。

## 常见问题

**和直接在聊天框里写有什么不同？**

聊天框只看得见你这次贴进去的内容。StoryMaker 把相关的人物、事实、伏笔从库里取出来，改完还给你一份变更预览。故事越长，差别越明显。

**一定要联网吗？**

本地记录、图谱、轨道的查看和编辑不需要联网。AI 生成、导入、改稿和编排要调用模型 API，需要网络。

**支持哪些模型？**

DeepSeek、OpenAI、智谱 GLM、阿里云百炼，也可以填任意 OpenAI 兼容接口。视频导入要选带视觉能力的模型。

**视频导入为什么慢？**

要切镜、抽帧、识别台词和画面，再把结果整理成场景、拍和镜头。片子越长越慢；素材本来就是文本的话，不用走视频导入。

**故事库能给别人吗？**

`.db` 文件拷过去就能打开，对方用相同或更新版本的 StoryMaker。旧版本的库结构会提示迁移。

## 参与

修改教程涉及的界面后，在配置好 StoryDB Python 环境的机器上运行 `pnpm tutorial:refresh`。它会构建桌面应用，用独立练习库走一遍中英文操作，更新截图并重新构建插件。请一并核对步骤、字幕与截图。

StoryMaker 以 AGPL-3.0 开源。遇到 bug 或想要一个功能，欢迎开 Issue 提需！

如果它帮到了您，欢迎对仓库点个 Star ！

## 许可证

StoryMaker 和随仓库提供的 StoryDB 源码采用 [GNU AGPL v3.0](LICENSE)（`AGPL-3.0-only`）。第三方依赖适用各自的许可证。
