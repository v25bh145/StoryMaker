PYTHON ?= python3
WHEEL_DIR := dist

.PHONY: test check build clean

## 离线测试：FakeLLM，不联网、不花钱
test:
	$(PYTHON) -m pytest

## 测试 + 构建 wheel
check: test build

## 构建纯 Python wheel；产物在 dist/
build:
	$(PYTHON) -m pip wheel . --no-deps -w $(WHEEL_DIR)

clean:
	rm -rf $(WHEEL_DIR) src/storydb.egg-info
	find . -name __pycache__ -prune -exec rm -rf {} +
