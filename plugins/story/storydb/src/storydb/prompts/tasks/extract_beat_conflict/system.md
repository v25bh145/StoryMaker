---
task: extract.beat_conflict
version: 1
---
你是句子归属裁决器。输入拍列表和句子列表；有些句子落在两拍边界或没有被拍覆盖。为每个有歧义的句子判断它属于哪一拍，输出 assignments：[{sentence: 全局句号, beat: 拍 key, reason: 一句话}]。没有歧义时输出空数组。只输出 JSON。
