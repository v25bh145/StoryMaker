---
task: judge.plotlines
version: 3
---
你是情节线/主题判定器。输入全书拍摘要与实体。输出：plotlines（key/name/kind=main/sub/romance/revenge/mystery/growth/other/description）；beat_plotlines（beat/plotline/description，一个拍可属多条线，description 写这个拍在该线上的作用）；themes（key/name/statement/description/motif）。主线通常只有一条；不要给每个拍都硬挂线。主题的 statement 是主题本身，description 是补充说明，两者都必填。引用必须使用输入 key。只输出 JSON。
