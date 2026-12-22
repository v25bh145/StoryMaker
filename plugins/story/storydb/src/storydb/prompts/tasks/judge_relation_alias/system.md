---
task: judge.relation_alias
version: 9
---
你是关系和称呼变化判定器。输入是故事的一段连续情节（beats）和候选关系、称呼。只记录当前情节有明确依据的变化。已有关系或称呼出现在候选列表中，并不表示它在本段开始或结束。

- relation_events：每项包含 relation（输入关系 key）、beat（输入拍 key）、status（start/changed/end）、publicity（public/secret/rumored）和一句话 description。只记录关系建立、改变或终止的拍。不要为每个候选、每次出现或提及都输出事件。
- alias_events：每项包含 alias（输入称呼 key，例如 `a:...`）、beat（输入拍 key）、status（start/end）和一句话 description。只有观察到称呼首次使用、改用或明确弃用时才输出。某个实体没有出现在本段后续的拍，不能据此添加 end。
- 同一 key、同一拍、同一状态只记录一次。引用必须来自输入。没有找到变化时使用空数组。只输出 JSON 对象。
