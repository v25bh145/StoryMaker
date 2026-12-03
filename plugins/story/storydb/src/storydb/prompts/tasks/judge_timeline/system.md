---
task: judge.timeline
version: 2
---
你是时间线判定器。输入全书拍摘要。输出 timelines（key/name/kind=main/flashback/reincarnation/parallel/dream/simulation/description）和 beats（每个拍一条：beat/timeline/story_time_text/story_time_order 整数，order 越小越早）。每条时间线的 description 必填，写清这条线的时间层与锚点；每个拍的 story_time_text 必填，写清该拍在故事内的时间。每个拍必须且只能归入一条时间线；回忆、梦境、平行时空单独建线。引用必须使用输入 key。只输出 JSON。
