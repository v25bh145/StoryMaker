# Prompt tasks

每个子目录是一个 task，必须包含：

- `system.md`：front matter 声明 `task` / `version`，正文是指令。
- `output.schema.json`：根为 object 的 JSON Schema。
- `examples.json`：可选，`[{ "input": ..., "output": ... }]`。

目录名是 task 的点号换下划线，例如 `extract.parse` → `extract_parse/`。
