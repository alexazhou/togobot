#560：**后端**的单实例 pid 文件已迁到 `<STORAGE_ROOT>/.run/backend.pid`（不再落本目录）。

本目录仍在使用，**不是**历史遗留：
- TUI 的 pid 就在本目录：`run/tui.pid`（`tui/tui_main.py`、`scripts/stop_tui.sh` 读它）；
- 只有**后端** pid 迁走了。若本目录仍有 `backend.pid`，说明那是 #560 之前启动的后端实例，
  `scripts/stop_backend.sh` 会回落到旧路径并明确提示，能停掉它。

新位置：`<STORAGE_ROOT>/.run/backend.pid`（默认开发形态即 `<repo>/dev_storage_root/.run/backend.pid`）。
