"""让 tests 包自带 src/ 的路径，不依赖 PYTHONPATH。"""
import pathlib
import sys

SRC = pathlib.Path(__file__).resolve().parent.parent / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))
