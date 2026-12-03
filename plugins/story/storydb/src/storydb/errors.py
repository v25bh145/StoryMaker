"""公共异常。

设计约束：库代码不调用 ``sys.exit``；所有失败都以异常返回给调用方。
"""
from __future__ import annotations

from typing import Any, Mapping


class StoryDBError(Exception):
    """所有 storydb 异常的基类。"""

    def __init__(self, message: str, *, details: Mapping[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        self.details = dict(details or {})

    def __str__(self) -> str:  # pragma: no cover - 简单委托
        return self.message


class SourceError(StoryDBError):
    """源文件不存在、编码错误、epub 损坏或空文本。"""


class SchemaError(StoryDBError):
    """数据库 schema 版本不匹配或缺少表。"""


class ConfigError(StoryDBError):
    """配置文件 JSON/schema 非法、profile/tier 不存在或缺少必填项。"""


class PromptError(StoryDBError):
    """prompt 注册表错误。"""


class PromptNotFoundError(PromptError):
    """请求的 task/version 不在任何一层。"""


class PromptFormatError(PromptError):
    """system.md、output.schema.json 或 examples.json 格式非法。"""


class LLMError(StoryDBError):
    """LLM 调用错误。"""


class LLMRequestError(LLMError):
    """网络、鉴权、超时或服务端错误。"""

    code = "E_LLM_REQUEST"


class LLMContextError(LLMRequestError):
    """请求的输入与输出预算超出模型限制。"""

    code = "E_LLM_CONTEXT"


class LLMOutputError(LLMError):
    """JSON 解析或 schema 校验失败，重试后仍失败。"""

    code = "E_LLM_OUTPUT"


class ValidationError(StoryDBError):
    """领域校验失败。"""


class PrototypeValidationError(ValidationError):
    """原型层不满足 schema/领域约束。"""


class ArrangementValidationError(ValidationError):
    """编排层不满足约束。"""


class TemplateValidationError(ValidationError):
    """模板 DB 形状不合法。"""


class TemplateLeakageError(ValidationError):
    """模板文本残留原故事专名。"""


class PersistenceError(StoryDBError):
    """原子写失败、外键或完整性检查失败。"""


class RenderError(StoryDBError):
    """场景缺失、文件写失败或字数更新失败。"""


class MergeError(StoryDBError):
    """video_add_episode 合并失败。"""


class MergeValidationError(MergeError):
    """合并结果未通过 FK / integrity / audit 校验。"""
