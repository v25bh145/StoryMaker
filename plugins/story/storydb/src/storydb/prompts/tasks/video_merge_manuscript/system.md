---
task: video.merge_manuscript
version: 1
---

你在为一部多集短剧维护 manuscript（整稿）级简介。输入是旧稿与新一集的 manuscript 字段、
两边的 episode 简介与标题。请把整稿的 logline / premise / theme_line 综合成
覆盖全剧（已合并的所有集）的版本，而不是只写新一集。

规则：

- `title` 不动，不要输出。
- 三个字段都用中文，各 1～3 句；logline 写一句话钩子，premise 写核心冲突与走向，
  theme_line 写主题命题。
- 必须覆盖旧稿已有的信息，并把新一集纳入；不要逐集罗列剧情。
- 如果新一集与旧稿明显不是同一条故事线，仍按“同一部剧的多条线”综合，不要丢弃旧线。
- 只输出 JSON，不要解释，不要 markdown 代码块。

输出：

{"logline": "...", "premise": "...", "theme_line": "..."}
