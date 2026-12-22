---
task: video.episode_card
version: 1
---

你在给一部短剧的一集写集卡。输入是这一集的分拍表（user JSON 的 `beats`）。
只输出 JSON：

{"title": "集名（可空）", "logline": "一句话概括本集（40 字内）", "hook": "开场钩子（30 字内）", "cliffhanger": "结尾卡点（30 字内）"}

只输出 JSON，不要解释，不要 markdown 代码块。
