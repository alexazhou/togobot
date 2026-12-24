#!/usr/bin/env bash
# 下载 real 测试用的 Go mock 二进制（alexazhou/llm_mock_server 的 GitHub Release 资产）。
#
# 为什么需要这个脚本：`tests/real` 由 Go `llm_mock_server` 驱动，按 Operator 口径
# 「不本地构建、只用发布产物」；而 `GITHUB_TOKEN` 跨不了仓，CI 里要用带跨仓读权限的
# `secrets.GH_PAT`（作 GH_TOKEN）。
#
# 取哪一份 = 该仓的「最新发布」Release：
#   - 只认非 draft、非 prerelease 的 Release，按 published_at 取最新；
#   - 资产按平台选（默认按 uname 自动识别，可用 MOCK_SERVER_ASSET 指定）；
#   - 最新发布里没有该资产时，顺延到列表里下一个「已发布且含该资产」的 Release。
#
# 为什么不用 Actions artifact，也不用 `/releases/latest`：
#   - Actions artifact 只保留 14 天，会过期；Release asset 不过期。
#   - GitHub 的「latest release」（`GET /repos/{repo}/releases/latest`，也就是
#     `gh release download` 不带 tag 时的默认目标）实测会滞后：v0.2.0 是更早建的 draft、
#     2026-12-19 才 publish，发布后 `/releases/latest` 仍指向 v0.1.0。所以这里自己按
#     published_at 排序挑最新，不信 latest 指针。
#
# 环境变量：
#   GH_TOKEN                    跨仓读权限的 token（CI: ${{ secrets.GH_PAT }}）；不设时退回 `gh auth token`
#   MOCK_SERVER_REPO            默认 alexazhou/llm_mock_server
#   MOCK_SERVER_ASSET           资产名；不设按 uname 自动选（linux-amd64 / linux-arm64 / darwin-arm64）
#   MOCK_SERVER_TAG             可选：指定 tag（默认 = 最新发布）
#   MOCK_SERVER_DEST            默认 <仓库根>/mock-server（不入库，见 .gitignore）
#   MOCK_SERVER_RELEASES_LIMIT  查最近多少个 Release，默认 30
#   GITHUB_ENV                  由 Actions 提供；存在时把 TEAMAGENT_LLM_MOCK_BIN / _TAG 写进去
#   MOCK_SERVER_FORCE_FETCH     设 1 时，即使本地已有 ${DEST} 也强制重新获取
#
# 本地短路：${DEST} 已存在且可执行时，脚本**直接复用、不去网上拉**（本地手动 `go build`
# 出来的二进制也走这条），既不查 Release 也不需要 GH_TOKEN。要重新获取：删掉 ${DEST}
# 或设 MOCK_SERVER_FORCE_FETCH=1。

set -euo pipefail

REPO="${MOCK_SERVER_REPO:-alexazhou/llm_mock_server}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${MOCK_SERVER_DEST:-${REPO_ROOT}/mock-server}"
RELEASES_LIMIT="${MOCK_SERVER_RELEASES_LIMIT:-30}"
ASSET="${MOCK_SERVER_ASSET:-}"

detect_asset() {  # 按 uname 选资产；认不出的平台返回 1
  local os arch
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m)
  case "${os}/${arch}" in
    linux/x86_64|linux/amd64)  echo mock-server-linux-amd64 ;;
    linux/aarch64|linux/arm64) echo mock-server-linux-arm64 ;;
    darwin/arm64)              echo mock-server-darwin-arm64 ;;
    *) return 1 ;;
  esac
}

sha256_of() {  # Linux 用 sha256sum，macOS 用 shasum（本地跑 real 测试也要能算）
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# 本地短路：${DEST} 已存在且可执行时直接复用，不再联网获取（本地手动构建的二进制同样适用）。
# 要强制重新下载：设 MOCK_SERVER_FORCE_FETCH=1 或删掉 ${DEST}。
if [[ -x "${DEST}" && -z "${MOCK_SERVER_FORCE_FETCH:-}" ]]; then
  size=$(wc -c < "${DEST}" | tr -d ' ')
  sha=$(sha256_of "${DEST}")
  echo "mock-server 本地已存在，跳过获取: dest=${DEST} size=${size}B sha256=${sha}"
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    {
      echo "TEAMAGENT_LLM_MOCK_BIN=${DEST}"
      echo "TEAMAGENT_LLM_MOCK_TAG=${MOCK_SERVER_TAG:-}"
    } >> "${GITHUB_ENV}"
  fi
  echo "已导出 TEAMAGENT_LLM_MOCK_BIN=${DEST}"
  exit 0
fi

if [[ -z "${ASSET}" ]] && ! ASSET=$(detect_asset); then
  echo "::error title=mock-server release::无法按平台自动选资产（uname=$(uname -s)/$(uname -m)）；请用 MOCK_SERVER_ASSET 指定（候选：mock-server-linux-amd64、mock-server-linux-arm64、mock-server-darwin-arm64、mock-server-windows-amd64.exe）"
  exit 1
fi

if [[ -z "${GH_TOKEN:-}" ]]; then
  if token=$(gh auth token 2>/dev/null) && [[ -n "${token}" ]]; then
    GH_TOKEN="${token}"
  else
    echo "::error title=mock-server release::缺少 GH_TOKEN（跨仓读 Release 要用带跨仓读权限的 token，CI 里应为 secrets.GH_PAT）"
    exit 1
  fi
fi
export GH_TOKEN

pick_tag() {  # stdout: 选中的 tag
  if [[ -n "${MOCK_SERVER_TAG:-}" ]]; then
    echo "${MOCK_SERVER_TAG}"
    return 0
  fi
  gh api "repos/${REPO}/releases?per_page=${RELEASES_LIMIT}" --jq \
    "[.[] | select(.draft == false and .prerelease == false)] | sort_by(.published_at) | reverse | map(select([.assets[].name] | index(\"${ASSET}\") != null)) | .[0].tag_name // empty" 2>/dev/null || true
}

TAG=$(pick_tag | tr -d '\r\n')
if [[ -z "${TAG}" ]]; then
  echo "::error title=mock-server release::${REPO} 最近 ${RELEASES_LIMIT} 个 Release 里没有「已发布（非 draft / 非 prerelease）且含资产 ${ASSET}」的版本"
  echo "修法（任选）：" >&2
  echo "  1) 看发布列表： gh release list -R ${REPO} --limit 5" >&2
  echo "  2) 看某个 Release 的资产： gh release view <tag> -R ${REPO} --json assets --jq '.assets[].name'" >&2
  echo "  3) 指定一个含 ${ASSET} 的 tag 重跑： MOCK_SERVER_TAG=<tag> bash scripts/fetch_mock_server.sh" >&2
  exit 1
fi

tmp_dir=$(mktemp -d)
trap 'rm -rf "${tmp_dir}"' EXIT

echo "下载 ${REPO} Release ${TAG} 的资产 ${ASSET}"
if [[ -n "${MOCK_SERVER_TAG:-}" ]]; then
  echo "  （tag 由 MOCK_SERVER_TAG 指定）"
else
  echo "  （按 published_at 选出的最新发布）"
fi
if ! gh release download "${TAG}" -R "${REPO}" -p "${ASSET}" -D "${tmp_dir}" --clobber; then
  echo "::error title=mock-server release::从 ${REPO} Release ${TAG} 下载 ${ASSET} 失败（gh release download 非零退出）"
  exit 1
fi

src="${tmp_dir}/${ASSET}"
if [[ ! -f "${src}" ]]; then
  echo "::error title=mock-server release::下载后找不到 ${ASSET}（目录内容：$(ls -1 "${tmp_dir}" | tr '\n' ' ')）"
  exit 1
fi

mkdir -p "$(dirname "${DEST}")"
install -m 0755 "${src}" "${DEST}"

size=$(wc -c < "${DEST}" | tr -d ' ')
sha=$(sha256_of "${DEST}")
echo "mock-server 资产: repo=${REPO} tag=${TAG} asset=${ASSET} size=${size}B sha256=${sha} dest=${DEST}"

# 冒烟：二进制能跑起来（不碰端口、不碰剧本）。架构不匹配/文件损坏会在这里暴露。
if ! "${DEST}" help > /dev/null; then
  echo "::error title=mock-server release::下载的 ${ASSET} 无法执行（架构不匹配或文件损坏）"
  exit 1
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "TEAMAGENT_LLM_MOCK_BIN=${DEST}"
    echo "TEAMAGENT_LLM_MOCK_TAG=${TAG}"
  } >> "${GITHUB_ENV}"
fi
echo "已导出 TEAMAGENT_LLM_MOCK_BIN=${DEST} TEAMAGENT_LLM_MOCK_TAG=${TAG}"
