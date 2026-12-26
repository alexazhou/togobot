# `console` help 体积基线

`console` 的 help 文本是**派生**出来的（设计见
`docs/design/2026-11-20-console-tool-metadata/console_tool_metadata_design.md` §5），
不再手抄。所以「体积」也会随派生结构变，需要一个**可复跑的基线**来回答两个问题：

1. 这次改动让 help 变胖了还是变瘦了（模型上下文成本）；
2. 有没有哪条命令的 help 单独膨胀（长尾比总量更容易失控）。

## 1. 量法（改数字前先读这一节）

| 项 | 口径 |
| --- | --- |
| 被测入口 | `service.funcToolService.consoleTool` 的 `HELP_SUMMARY` / `HELP_DETAIL` |
| 触发方式 | 两者都是 **PEP 562 惰性属性**（模块级 `__getattr__`），`import` 不派生，**读属性才派生**；每次读都会按当刻的工具声明重新拼 |
| 单位 | **UTF-8 字节**（`len(text.encode("utf-8"))`，含换行符） |
| summary | `HELP_SUMMARY` 一份整体字节数 + 行数（`len(text.splitlines())`） |
| detail | `HELP_DETAIL` 是 `{命令 key: 该命令的 help 正文}`：条目数、逐条字节、总和、最大 / 最小 |
| 不计入 | `help <resource>` 这类聚合视图（它由多条 detail 拼成，按 detail 逐条计已覆盖，不重复计总量）；`console` 工具 schema 本身的字节数 |
| 时点 | detail 是「命令 key 全集」，包含容器命令（`container note`）、`config` / `resource` / `task folder-*` 等全部现役子命令 |

复跑命令（直接读取当前源码派生结果）：

```bash
PYTHONPATH=src .venv/bin/python3 -c '
from service.funcToolService import consoleTool
summary = consoleTool.HELP_SUMMARY
detail = consoleTool.HELP_DETAIL
items = sorted(((k, len(v.encode("utf-8"))) for k, v in detail.items()), key=lambda x: (-x[1], x[0]))
print("summary_bytes:", len(summary.encode("utf-8")))
print("summary_lines:", len(summary.splitlines()))
print("detail_entries:", len(detail))
print("detail_bytes_total:", sum(b for _, b in items))
print("detail_bytes_max:", items[0])
print("detail_bytes_min:", items[-1])
for k, b in items:
    print(f"  {k}: {b}")
'
```

## 2. 基线读数（当前实测）

| 指标 | #317 收拢后（历史） | 当前基线 | 变化 |
| --- | --- | --- | --- |
| `summary_bytes` | 1042 | **1269** | +227 |
| `summary_lines` | 14 | **17** | +3 |
| `detail_entries` | 28 | **39** | +11 |
| `detail_bytes_total` | 19008 | **29446** | +10438 |
| `detail_bytes_max` | 2735（`task update`） | **2744**（`task update`） | +9 |
| `detail_bytes_min` | 83（`room ls`） | **107**（`dept ls`） | +24 |

> 增长主要来自新增的 `config *`（`ls`/`get`/`test`/`validate`）、`resource *`（`ls`/`get`/`upload`/`download`/`rm`）以及 `task folder-create` / `task folder-modify` 等 11 条子命令与既有命令的说明扩充。

## 3. 逐条明细（当前实测，按字节降序）

| 命令 key | UTF-8 字节 |
| --- | --- |
| `task update` | 2744 |
| `agent update` | 2006 |
| `task create` | 1816 |
| `dept update` | 1771 |
| `task ls` | 1604 |
| `agent create` | 1420 |
| `room update` | 1314 |
| `dept create` | 1252 |
| `room ls` | 1225 |
| `role update` | 863 |
| `role create` | 858 |
| `config ls` | 830 |
| `task folder-modify` | 806 |
| `resource ls` | 790 |
| `dept rm` | 769 |
| `room create` | 708 |
| `agent get` | 668 |
| `config test` | 645 |
| `resource upload` | 593 |
| `room rm` | 558 |
| `room get` | 553 |
| `config get` | 540 |
| `dept get` | 538 |
| `resource download` | 503 |
| `task folder-create` | 483 |
| `container note` | 378 |
| `task get` | 359 |
| `agent dm` | 331 |
| `agent wake` | 318 |
| `resource get` | 290 |
| `role rm` | 290 |
| `role ls` | 283 |
| `config validate` | 249 |
| `resource rm` | 249 |
| `role get` | 221 |
| `time get` | 212 |
| `reload` | 189 |
| `agent ls` | 113 |
| `dept ls` | 107 |

## 4. 已知限制

- 体积与「实际 token」不是同一个量（token 分词依赖模型），本表只做**同口径前后对比**，
  不要跨口径引用比例。
- 读数依赖工具声明的**当刻快照**：新增工具 / 新增参数都会让 `detail_bytes_total` 变，
  所以这张表要跟版本走，别当成不变量。
