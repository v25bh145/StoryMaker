"""模板抽象与实例化。"""
from .digest import load_digest
from .service import abstract_template_db, instantiate_template_db

__all__ = ["load_digest", "abstract_template_db", "instantiate_template_db"]
