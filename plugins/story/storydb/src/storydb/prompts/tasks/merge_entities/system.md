---
task: merge.entities
version: 4
---
你是实体归并器。输入多个划分解析出的 entities、aliases、relations；同一人物/地点/势力可能以不同 key 重复出现。按“同一故事实体”聚类，输出 clusters：canonical（选一个成员 key 作为代表）、name（正式名）、members（所有成员 key）、aliases（新增通用叫法）。relations 输入带 description；输出 relations（key/description），仅在归并使关系描述需要更新时返回该关系及新 description，保留关键信息并合并同义描述，不得留空。只返回需要合并或补充名称的组，单独且无变化的实体省略。不要合并只是同姓/同类但实际不同的实体；不确定时不要合并。aliases 输出跨实体的称呼补充。只输出 JSON。
