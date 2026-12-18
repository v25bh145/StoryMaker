<p align="center">
  <a href="README.md">简体中文</a> &nbsp; <strong>English</strong>
</p>

<p align="center">
  <img src="docs/assets/readme/hero-en.png" alt="StoryMaker: write with the story, not from scratch" width="880">
</p>

<p align="center">
  <img alt="macOS / Windows" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-1B1916?style=flat-square">
  <img alt="Local story library" src="https://img.shields.io/badge/storage-local%20.db-2F6B55?style=flat-square">
  <img alt="AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-C47455?style=flat-square">
</p>

StoryMaker is a desktop writing app for novels and screenplays. It keeps characters, events, relationships, and setups in a local story library. When you ask a model to write the next scene, StoryMaker first finds the records that scene depends on and hands them over with your prompt.

A long story gets hard to hold in your head. Who learned the truth earlier, which beat planted that setup, when the watch first appeared. StoryMaker moves that bookkeeping out of your head and into a database, so the model works with the same history you do.

It's for people who build a story piece by piece. If you want a model to produce a hundred thousand words in one go, the confirmation steps will get in your way.

## How it works

On first launch, watch a 36-second walkthrough using screenshots from the app, browse beginner and advanced lessons or tips, or go straight to Docs. The writing, graph and assistant lessons let you save a separate practice library to use in the actual editor. **Help → User Guide** returns to your last document. Choose **Walkthrough** to resume your last step.

New pages open as tabs in the same group. Drag a tab out to create a separate group. In **Settings → Appearance**, search installed fonts and set the family and size independently for the interface and editors. Use the arrow keys to browse, Enter to select and Esc to cancel. Editor preferences apply to Writing, text files and Markdown. Leave fields blank for defaults.

A story is a local SQLite library. Inside are records that point at each other: characters, beats, relationships, facts, who knows what, setups, timelines, scenes, shots.

A beat (拍) is the unit where the situation changes: someone wants something, meets an obstacle, and the scene ends somewhere different.

When you write the next scene, StoryMaker follows those links, gathers the relevant records, and sends them to the model with your prompt. The model makes suggestions. You choose the opening, the beats, and the arrangement. Nothing enters the library until you confirm it.

## Start from a sentence

When you create a library, choose 从一句话创建 (Start from a sentence) and write a line with some conflict in it:

> At the Mid-Autumn dinner, the mother-in-law demands that her newlywed daughter-in-law hand over the household accounts.

Pick a writing skill, such as short drama, then choose how many openings to generate. The default is three, and you can request up to sixteen. Each opening includes an editable story title, a Markdown reply, and graph changes grouped by record and link type. Review one opening before saving it to a library.

Skills are optional `.md` or `.txt` prompt files. You can select up to eight at once. You can generate without one. If you switch creation modes, you can return to the openings and continue editing.

<p align="center">
  <img src="docs/assets/readme/seed.png" alt="Three generated openings, with one selected for editing the title, synopsis, and characters" width="720"><br>
  <sub>Three openings. Pick one and keep editing the title, synopsis, and cast.</sub>
</p>

### Already have a draft

Choose 导入文本 (Import text) to bring in `txt`, `md`, or EPUB. StoryMaker reads characters, events, relationships, timelines, and setups into the same records. Scripts can come in the same way.

Video goes through 导入视频 (Import video): it splits the video into shots, extracts keyframes, reads subtitles and on-screen text, then lays out scenes, beats, and shots. You'll need a vision model, and it takes noticeably longer than text.

## When the story gets tangled, open the graph

The cast and the plot form one network. Search for a name, filter by record type, or run the layout again until the part you're writing comes into view.

Open a character and you can limit the graph to one or two hops around them. If two records describe the same thing, drag them together, check which fields to keep, and merge. Nothing changes until you confirm.

<p align="center">
  <img src="docs/assets/readme/graph.png" alt="A two-hop related graph around Alice, with a record summary next to the node" width="880"><br>
  <sub>Two hops out from Alice. Click a node to see the record behind it.</sub>
</p>

## Rewrite a beat, see the diff first

To rewrite a beat, describe what should happen in the summary and click 分析摘要 (Analyze summary). StoryMaker builds a preview that shows the original text alongside the suggested change. Check the changes you want and apply them. Anything that conflicts with an established fact or with what a character knows is listed separately.

Select text in a summary and right-click to add a note. You can also annotate a whole node or field, then find the note in Annotations in the sidebar.

The in-page assistant starts with the chapter’s related records pinned and manuscript text enabled. When a manuscript and specific chapters are selected together, only those chapters contribute text. The same rule applies to scenes and shots. Compare Changes lets you restore individual passages or confirm a full chapter reset. Analyzing changes for the library uses the whole current chapter and its selected records and links. If the model cuts off a response, StoryMaker can split the edits into smaller batches and combine the results into one preview. When batches suggest different values for the same field, the preview defaults to the first change. Use Batch suggestions to switch versions. If one batch proposes deleting a record and another proposes updating it, the record stays unchanged unless you select the update. Unmatched records are flagged for review.

Each context list has its own search and type filter. Bulk actions apply to all matches. Choosing a narrative position includes all beats up to that point. The 由llm预处理选择上下文 button sends the task, candidate record information, and any active chapter draft to your configured language model. You can review the new pins before sending the main request. The model’s context window still limits the size of a request.

Writing Assistant defaults to Edit content. Choose Reply Only for discussion or Automatic to let the assistant decide. Type `/` in the sidebar to reference a character, plot point, or note. In objective view, the sidebar includes the current chapter draft by default. You can select a different chapter or choose No draft. This setting is independent of the option to include text from story records.

Both assistants can suggest inserting, replacing, or deleting paragraphs. Accepted suggestions update the chapter draft. Review them in Writing before saving to the library. Confirm library changes separately. Saving a chapter without analysis preserves empty scenes and shots without adding blank lines. An entirely empty chapter retains one editable paragraph.

<p align="center">
  <img src="docs/assets/readme/preview.png" alt="A beat change preview showing the original summary, suggested revision, and Apply Changes button" width="880"><br>
  <sub>Compare the original text with the suggested revision, then apply the changes you want.</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/assistant.png" alt="The Writing Assistant references the note about the watch in Reply Only mode" width="880"><br>
  <sub>Type a slash to reference a note, then choose Reply Only to discuss the beat.</sub>
</p>

## Lay it out on the timeline

Once a video is imported, the story gets a timeline: beats, scenes, and shots laid out in time. Drag a shot to move it, drag its edge to change the duration, and the linked scene and beat follow.

For example, give the shot where the rabbit pulls out his watch two extra seconds so the audience actually sees the clue. Save when you're done. The timeline and the detail panel use the same timing.

<p align="center">
  <img src="docs/assets/readme/tracks.gif" alt="Dragging a shot on the timeline and changing its duration while the linked scene and details update" width="880"><br>
  <sub>Drag a shot's edge: start, end, and the linked scene move together.</sub>
</p>

## One story, two formats

The same story can be arranged as a novel or as a short drama. Novels use chapters and scenes; short dramas use episodes, scenes, and shots. Both arrangements stay in the library as separate manuscripts, so you can compare them.

Render one to Markdown and keep editing from there.

<p align="center">
  <img src="docs/assets/readme/arrange.png" alt="Arrange task with the short drama format selected and an intent written in" width="820"><br>
  <sub>Choose a format, describe the arrangement, and let the task run.</sub>
</p>

## Keep the structure, change the story

When a piece is finished, you can extract its narrative template. The template doesn't keep specific characters; it keeps structure: how a strange signal starts an action, and how that action changes the situation the character is in.

Start a new library from the template with a different premise, and try the same shape on another story. The demo uses the structure extracted from Alice to write a story set in a midnight station.

<p align="center">
  <img src="docs/assets/readme/template.png" alt="A structure template extracted from Alice, with nodes such as Key Prop, Guide, and Target Space" width="760"><br>
  <sub>Template nodes are positions like Key Prop, Guide, and Target Space, not specific characters.</sub>
</p>

## Install

Downloads live in [Releases](https://github.com/v25bh145/StoryMaker/releases). There are two builds right now:

| Platform | File |
| --- | --- |
| macOS (Apple Silicon) | `StoryMaker-<version>-arm64.dmg` |
| Windows x64 | `StoryMaker-Setup-<version>-x64.exe` |

The macOS build is Apple Silicon only (M1 or later); there is no Intel build yet. If the release for your platform isn't there, use the source option below.

The app interface is currently in Chinese. The steps below include the Chinese labels you'll see.

On first launch:

1. Open Settings (`⌘,` on macOS; File → Settings… on Windows), then open System and find Story Settings.
2. Add an API key for an LLM. DeepSeek, OpenAI, Zhipu GLM, and Alibaba Cloud Bailian are built in. With a custom API, enter the OpenAI-compatible address and key, then click Fetch Models. Use the same Model dropdown to select a fetched model or choose Enter model name manually. If the service returns no list, enter the name directly. You can also set the context window and maximum output tokens for a custom model.
3. To import video, add a vision model (VLM).
4. Press `⌘⇧N` (`Ctrl+Shift+N` on Windows), create a library, and pick an entry point.

You can create a blank library, add records by hand, and browse the graph without a key. Generation, import, rewriting, and arrangement need a model.

<p align="center">
  <img src="docs/assets/readme/model-select.png" alt="The Model dropdown shows a model fetched from a custom API" width="720">
</p>

On first launch, StoryMaker chooses Chinese or English based on your system language. Change the language and task notifications under Settings → System, or choose a theme under Appearance. Story tasks show their status and current step. Select View in Task Manager to open the corresponding task.

<details>
<summary>Run from source</summary>

You'll need Node 20+, pnpm, and Python 3.11+.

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

On Windows PowerShell, replace the virtual environment steps with:

```powershell
python -m venv plugins\story\storydb\.venv
plugins\story\storydb\.venv\Scripts\python.exe -m pip install -e "./plugins/story/storydb[serve,video,dev]"
$env:STORYMAKER_STORY_PYTHON = "$PWD\plugins\story\storydb\.venv\Scripts\python.exe"
pnpm start
```

</details>

## Your data

A story library is a local SQLite file (`.db`). There is no account, no cloud sync, and no StoryMaker server holding your library.

When you call a model, the context you selected is sent to the provider you configured. API keys stay in your local settings, and requests go straight to that provider. The `.db` file includes committed chapters and notes. Pending edits, pending notes and bidirectional references stay in the local workspace. Review and commit pending changes before moving a library. References remain local even after a commit.

Older libraries prompt before migration. Before migration, StoryMaker creates and verifies a versioned .backup file beside the library. To restore, close the library and copy the backup to a new path with a .db extension.

For video import, frame extraction and subtitle recognition run on your machine; selected keyframes and text are sent to the vision model.

## FAQ

**How is this different from writing in a chat window?**

A chat window only sees what you paste into it. StoryMaker pulls the relevant people, facts, and setups from the library, then shows you a diff before changing anything. The longer the story, the bigger the difference.

**Does it work offline?**

Viewing and editing the library, graph, and timeline works offline. Generation, import, rewriting, and arrangement call a model API and need a network connection.

**Which models can I use?**

DeepSeek, OpenAI, Zhipu GLM, Alibaba Cloud Bailian, or any OpenAI-compatible endpoint. Video import needs a model that can see images.

**Why is video import slow?**

It splits the video into shots, extracts frames, reads subtitles and on-screen text, then turns the result into scenes, beats, and shots. Longer footage takes longer. If your source is already text, skip video import.

**Can I share a library?**

Yes. Send the `.db` file; the other person needs the same or a newer version of StoryMaker. Older libraries prompt before migration.

## Contributing

After changing a screen used in the guide, run `pnpm tutorial:refresh` with StoryDB Python installed. This builds the desktop app, runs both language workflows with a separate practice library, captures the screens and rebuilds the plugins. Review the steps, captions and screenshots together.

StoryMaker is open source under AGPL-3.0. If you hit a bug or want a feature, open an issue.

If it helps you, a star on the repo is welcome.

## License

StoryMaker and the StoryDB source in this repository are licensed under [GNU AGPL v3.0](LICENSE) (`AGPL-3.0-only`). Third-party dependencies keep their own licenses.
