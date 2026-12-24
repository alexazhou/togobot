# real 测试的 Go mock 二进制：从 GitHub Release 下载（不本地构建）

`tests/real/` 的 LLM mock 由 Go `llm_mock_server` 驱动，二进制**不在本地/容器内编译**，
而是从 `alexazhou/llm_mock_server` 的 **GitHub Release「最新发布」**下载（Release asset 不会过期）。

## 怎么取（推荐：跑 CI 用的同一份脚本）

```bash
bash scripts/fetch_mock_server.sh
```

脚本做的事（`MOCK_SERVER_DEST` 默认 `<仓库根>/mock-server`，已 gitignore）：

- **本地短路**：该文件已存在且可执行时直接复用、不联网（连 `GH_TOKEN` 都不用），打印 dest/size/sha256；要重新拉设 `MOCK_SERVER_FORCE_FETCH=1` 或删掉文件；

- 取该仓「最新发布」：非 draft、非 prerelease 的 Release 里按 `published_at` 取最新，且**含当前平台的资产**（最新那条缺资产就顺延到下一条含该资产的发布）；
  - **不用 GitHub 的 `/releases/latest`**（= `gh release download` 不带 tag 的默认目标）：实测它会滞后 —— `v0.2.0` 是更早建的 draft、2026-12-19 才 publish，发布后 `/releases/latest` 仍指着 `v0.1.0`；
  - 也不再用 Actions artifact 的 run id：artifact 只留 14 天，会过期。
- 资产名按 `uname` 自动选（Linux x86_64 → `mock-server-linux-amd64`，Linux arm64 → `mock-server-linux-arm64`，macOS arm64 → `mock-server-darwin-arm64`）；也可用 `MOCK_SERVER_ASSET` 指定。
- 下载 → `install -m 0755` → 打印 `size`/`sha256` → 冒烟 `mock-server help` → 在 Actions 里把 `TEAMAGENT_LLM_MOCK_BIN` / `TEAMAGENT_LLM_MOCK_TAG` 写进 `GITHUB_ENV`。

CI（`.github/workflows/test.yml` 的 `Fetch mock-server release` 步骤）用同一脚本，
`GH_TOKEN: ${{ secrets.GH_PAT }}`（`GITHUB_TOKEN` 跨不了仓）；本地已 `gh auth login` 时可不设 `GH_TOKEN`（脚本退回 `gh auth token`）。

## 手动下载

```bash
gh release list -R alexazhou/llm_mock_server --limit 5      # 选最新发布的 tag
gh release download <TAG> -R alexazhou/llm_mock_server \
  -p mock-server-linux-amd64 -D /tmp/mock-artifact --clobber
install -m 0755 /tmp/mock-artifact/mock-server-linux-amd64 /usr/local/bin/mock-server
sha256sum /tmp/mock-artifact/mock-server-linux-amd64 /usr/local/bin/mock-server   # 两行必须一致
```

### 平台选择

| 场景 | 资产 |
|---|---|
| GitHub Actions（CI，ubuntu runner） | `mock-server-linux-amd64` |
| Apple Silicon 上跑 **linux/arm64** 容器 | `mock-server-linux-arm64`（**原生，别再用 `--platform linux/amd64` 走模拟**） |
| macOS 本机直接跑 | `mock-server-darwin-arm64` |
| Windows | `mock-server-windows-amd64.exe` |

> `v0.2.0` 起四个平台的 Release 资产齐全；二进制静态链接（`CGO_ENABLED=0`）。

## 跑测试时用到的环境变量

| 变量 | 必填 | 含义 |
|---|---|---|
| `TEAMAGENT_LLM_MOCK_BIN` | 是 | 二进制路径（找不到 `mock-server` 时驱动会给下载指引） |
| `TEAMAGENT_LLM_MOCK_SHA256` | 否 | pin 期望 sha256；设了就必须与二进制一致，否则直接报错。**不能当跨版本常量**（Go 构建非逐字节可复现，换发布就要重算） |
| `TEAMAGENT_LLM_MOCK_TAG` | 否 | 报错提示里用到的 tag；由 `fetch_mock_server.sh` 写进 `GITHUB_ENV` |

```bash
bash scripts/fetch_mock_server.sh
TEAMAGENT_LLM_MOCK_BIN=./mock-server \
PYTHONPATH=src python -m pytest tests/real -q -s -p no:cacheprovider
```

启动时驱动会打印并在代码里**断言**三件事（任一不符即报错）：
1. 二进制的 sha256（与 `TEAMAGENT_LLM_MOCK_SHA256` 比对，若设置）；
2. 目标端口的 LISTEN owner pid == 本次拉起的子进程 pid；
3. `/proc/<pid>/exe` 的 sha256 == 二进制的 sha256（防「容器里有旧二进制、跑的其实是它」；macOS 无 `/proc`，该项跳过）。

## 想固定某个版本 / 取不到资产时

- 固定版本：`MOCK_SERVER_TAG=v0.2.0 bash scripts/fetch_mock_server.sh`（或手动 `gh release download <tag> ...`）。
- 列表里没有「已发布且含该资产」的版本：脚本 `::error` 并打印修法（`gh release list` / `gh release view <tag> --json assets`）。
- 换版本后 sha256 会变，设了 `TEAMAGENT_LLM_MOCK_SHA256` 的话要跟着改。

> CI（`.github/workflows/test.yml`）已不钉任何 run id / 版本号：它每次取该仓最新发布的 Release 资产。
