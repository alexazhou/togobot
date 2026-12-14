#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# pid 文件跟着**实例**的 STORAGE_ROOT 走（#560）：
#   - 显式导出 `STORAGE_ROOT` 时用它（与后端 appPaths 的优先级一致）；
#   - 否则用开发形态默认的 `<repo>/dev_storage_root`。
# 打包形态（~/.togospace）请显式传 `STORAGE_ROOT=$HOME/.togospace`。
STORAGE_ROOT_DIR="${STORAGE_ROOT:-$ROOT/dev_storage_root}"
# 目录以点开头（隐藏），与 storage root 下其它隐藏目录习惯一致。
PID_FILE="$STORAGE_ROOT_DIR/.run/backend.pid"
# #560 之前 pid 在代码目录下；老实例还活着时必须能停掉（否则「明明在跑却停不掉」）。
LEGACY_PID_FILE="$ROOT/run/backend.pid"

_stop() {
  local pid_file="$1"
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [ -z "${pid:-}" ]; then
    echo "pid 文件内容为空或不可读：$pid_file（已删除残留）" >&2
    rm -f "$pid_file"
    return 1
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "pid 文件指向的进程 $pid 已不存在（陈旧残留，已删除）：$pid_file" >&2
    rm -f "$pid_file"
    return 1
  fi
  kill "$pid" && echo "后端已停止 (PID $pid, pid 文件 $pid_file)"
}

if [ -f "$PID_FILE" ]; then
  _stop "$PID_FILE"
  exit 0
fi

if [ -f "$LEGACY_PID_FILE" ]; then
  echo "注意：当前位置没有 pid 文件，只在旧位置找到：$LEGACY_PID_FILE" >&2
  echo "      说明这个实例是 #560（pid 迁到 STORAGE_ROOT）之前启动的；本次按旧路径停止。" >&2
  _stop "$LEGACY_PID_FILE"
  exit 0
fi

echo "后端未运行（已查找：$PID_FILE、$LEGACY_PID_FILE）" >&2
exit 1
