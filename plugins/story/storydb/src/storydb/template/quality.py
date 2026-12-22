"""模板实例的结构规则。

这里不生成任何情节、场景或人物描述；文本字段由模板任务模型提供，
缺失时由校验层拒绝。importance 只按人物在拍中的出现频率分层。
"""
from __future__ import annotations


def character_importance(frequency: float, *, lead: bool = False) -> int:
    """按出现频率给人物 importance 1–5。

    出现频率最高的人物（lead）固定为 5；其余按占全部拍的比例分档：
    ≥60% 为 4，≥40% 为 3，≥20% 为 2，其余 1。
    """
    if lead:
        return 5
    if frequency >= 0.60:
        return 4
    if frequency >= 0.40:
        return 3
    if frequency >= 0.20:
        return 2
    return 1
