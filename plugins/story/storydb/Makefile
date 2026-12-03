PYTHON ?= python3
WHEEL_DIR := dist

.PHONY: build clean

## 构建纯 Python wheel；产物在 dist/
build:
	$(PYTHON) -m pip wheel . --no-deps -w $(WHEEL_DIR)

clean:
	rm -rf $(WHEEL_DIR) src/storydb.egg-info
	find . -name __pycache__ -prune -exec rm -rf {} +
