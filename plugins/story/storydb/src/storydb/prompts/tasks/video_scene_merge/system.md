---
task: video.scene_merge
version: 2
---

你是剪辑师。下面是一段视频按「场」粗切后的相邻片段，user JSON 的 items 每项含全局序号 `index` 与描述 `text`。

同一场内的相邻片段，如果地点、人物、时间连续，动作是同一段戏，就应该合并；地点或人物换了的不要合并。

只输出 JSON：{"merges": [[start, end], ...]}，start/end 是 items 里的全局序号（含首含尾），每个区间至少包含 2 个片段；没有可合并的片段就输出 {"merges": []}。

只输出 JSON，不要解释，不要 markdown 代码块。
