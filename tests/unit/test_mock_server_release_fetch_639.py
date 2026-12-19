"""守住 #639 的口径：CI 取 mock-server 二进制改用 llm_mock_server 的「最新发布」Release 资产。

本文件守住四件事：
1. **不再钉死 Actions artifact**：workflow 里没有 `MOCK_SERVER_RUN_ID`，脚本里没有
   `gh run download` / `actions/runs`，也没有旧 run id 字面量；
2. **取「最新发布」而不是 `/releases/latest`**：脚本按 `published_at` 排序挑最新（实测
   `/releases/latest` 在 v0.2.0 发布后仍指向 v0.1.0），workflow 调的是同一份脚本；
3. **脚本可执行**：workflow 引用的脚本存在、带可执行位、`bash -n` 语法通过；
4. **驱动侧文案同步**：`tests/go_mock.py` 的下载指引指向 Release（不再念 `gh run download` / 旧 run id）。
"""
import os
import subprocess

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_WORKFLOW = os.path.join(_REPO_ROOT, ".github", "workflows", "test.yml")
_SCRIPT_REL = "scripts/fetch_mock_server.sh"
_SCRIPT = os.path.join(_REPO_ROOT, _SCRIPT_REL)
_GO_MOCK = os.path.join(_REPO_ROOT, "tests", "go_mock.py")
_OLD_RUN_IDS = ("46288104703", "47619767488")


def _read(path: str) -> str:
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def _code_only(text: str) -> str:
    """去掉整行注释（脚本里「为什么不用 /releases/latest」这类说明写在注释里，不算代码引用）。"""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def test_workflow_uses_release_script_not_pinned_run():
    text = _read(_WORKFLOW)
    assert "MOCK_SERVER_RUN_ID" not in text
    for run_id in _OLD_RUN_IDS:
        assert run_id not in text
    assert f"bash {_SCRIPT_REL}" in text
    # 跨仓读 Release 要用带跨仓读权限的 GH_PAT
    assert "GH_TOKEN: ${{ secrets.GH_PAT }}" in text


def test_script_fetches_latest_published_release():
    code = _code_only(_read(_SCRIPT))
    assert "gh run download" not in code
    assert "/actions/runs" not in code
    assert "/releases/latest" not in code  # latest 指针会滞后，改按 published_at 排
    assert "sort_by(.published_at)" in code
    assert "gh release download" in code
    for run_id in _OLD_RUN_IDS:
        assert run_id not in code


def test_script_is_executable_and_syntax_ok():
    assert os.path.isfile(_SCRIPT)
    assert os.access(_SCRIPT, os.X_OK)
    subprocess.run(["bash", "-n", _SCRIPT], check=True)


def test_go_mock_download_hint_points_to_release(monkeypatch):
    import tests.go_mock as go_mock

    monkeypatch.delenv("TEAMAGENT_LLM_MOCK_TAG", raising=False)
    hint = go_mock.download_hint()
    assert "gh release download" in hint
    assert "gh run download" not in hint
    assert _SCRIPT_REL in hint  # 指向 CI 用的同一份脚本

    monkeypatch.setenv("TEAMAGENT_LLM_MOCK_TAG", "v9.9.9")
    assert "gh release download v9.9.9" in go_mock.download_hint()

    source = _read(_GO_MOCK)
    assert not hasattr(go_mock, "_PINNED_RUN_ID")
    assert "gh run download" not in source
    for run_id in _OLD_RUN_IDS:
        assert run_id not in source
