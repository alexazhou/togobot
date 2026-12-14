"""单实例 pid 文件的**位置与行为**判据（#560）。

背景（实测事实，不是推测）：改造前 pid 路径是
`<repo>/run/backend.pid`（`os.path.dirname(__file__)/../run`）——**只由代码位置决定**，
与 `STORAGE_ROOT` / `db_path` / 端口全无关。两个可复现后果：

1. 同一份代码目录下，"不同数据目录 + 不同端口"的两个**合法**实例也互斥；
2. **主仓 8180 后端在跑时**，在主仓目录里起的测试后端被误拒（外部症状：
   `tests/lifecycle/migrate/test_migrate_guard_readability.py` 假红 2 条）。

本文件钉的是**修好之后**的行为，全部用真子进程 + 真文件系统观察，不调内部函数代替：
要证明的是「pid 文件跟着 STORAGE_ROOT 走」这个**外部可观察**事实，mock 掉进程与文件就
什么也证明不了。

⚠️ 这些用例**不要求** 8180 在跑，也不受影响：每个实例都用自己的 `STORAGE_ROOT`
（`tmp_path` 下），与仓库内任何运行中的实例互不干扰 —— 这正是本单要修的东西。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

import db
from util import configUtil

REPO_ROOT = Path(__file__).resolve().parents[3]
SRC_DIR = REPO_ROOT / "src"
MIGRATIONS_DIR = REPO_ROOT / "assets/migrate"


# ── 现场构造：真库 + 真 config + 真进程 ──────────────────────────────────────

def _migrated_db(tmp_path: Path) -> Path:
    """建一个只有 schema 的空库（不含团队数据：启动恢复阶段几乎零开销）。"""
    db_path = tmp_path / "data" / "data.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, verbose=False)
    return db_path


def _config_dir(tmp_path: Path, db_path: Path, port: int = 0) -> Path:
    """指向指定库的 config 目录（`setting.json` 由模板生成后改 db_path / workspace_root）。"""
    cfg_dir = tmp_path / "config"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    configUtil.ensure_config_dir(str(cfg_dir))
    setting_path = cfg_dir / "setting.json"
    setting = json.loads(setting_path.read_text(encoding="utf-8"))
    setting["db_path"] = str(db_path)
    setting["workspace_root"] = str(tmp_path / "workspace")
    setting["bind_port"] = port
    setting_path.write_text(json.dumps(setting, ensure_ascii=False, indent=2), encoding="utf-8")
    return cfg_dir


def _env(storage: Path, **overrides: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k != "TOGOSPACE_DESKTOP"}
    env["PYTHONPATH"] = os.pathsep.join([str(SRC_DIR), env.get("PYTHONPATH", "")]).rstrip(os.pathsep)
    env["STORAGE_ROOT"] = str(storage)
    env.update(overrides)
    return env


def _wait_for(proc: "subprocess.Popen[str]", needle: str, timeout: float = 120.0) -> list[str]:
    """收输出直到出现 needle / 进程退出 / 超时，返回已收行（超时也返回，便于报现场）。"""
    import threading

    lines: list[str] = []

    def _reader() -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            lines.append(line)

    threading.Thread(target=_reader, daemon=True).start()
    deadline = time.time() + timeout
    while time.time() < deadline:
        if any(needle in line for line in lines):
            break
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    return lines


def _start(
    *,
    tmp_path: Path,
    storage: Path,
    name: str,
    extra_args: tuple[str, ...] = (),
    env_overrides: dict[str, str] | None = None,
) -> "subprocess.Popen[str]":
    """在独立 `STORAGE_ROOT` 下启动一个真后端（端口 0 = 内核分配）。"""
    sub = tmp_path / name
    sub.mkdir(parents=True, exist_ok=True)
    cfg_dir = _config_dir(sub, _migrated_db(sub), port=0)
    proc = subprocess.Popen(
        [sys.executable, str(SRC_DIR / "backend_main.py"), "--config-dir", str(cfg_dir), *extra_args],
        cwd=str(REPO_ROOT),
        env=_env(storage, **(env_overrides or {})),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    lines = _wait_for(proc, "已监听")
    if not any("已监听" in line for line in lines):
        _stop(proc)
        raise AssertionError(f"后端未能启动（{name}）：\n{''.join(lines)}")
    return proc


def _stop(proc: "subprocess.Popen[str]") -> None:
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:  # pragma: no cover - 兜底
        proc.kill()
        proc.wait(timeout=10)


def _pid_file(storage: Path) -> Path:
    return storage / ".run" / "backend.pid"


def _legacy_repo_pid() -> Path:
    """#560 之前的位置（代码目录下的 `run/backend.pid`）——**只读观察**用。

    主线用例里只读不写；需要造残留的用例把它 monkeypatch 到 tmp 布局，避免往真仓库写文件。
    """
    return REPO_ROOT / "run" / "backend.pid"


def _read_or_none(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except FileNotFoundError:
        return None


# ── 一、pid 文件落在 STORAGE_ROOT 下（本单的核心事实） ────────────────────────

def test_pid_file_lives_under_storage_root_and_second_instance_is_rejected(tmp_path: Path) -> None:
    """pid 落在 `<STORAGE_ROOT>/.run/backend.pid`；同 STORAGE_ROOT 的第二个实例仍被拒（带真实 PID、退出码 1）。

    两个断言合成一条，是因为它们必须**同时**成立才叫"改对了"：只搬路径而丢了保护、
    或者保住保护却还在用代码目录，都过不了。
    """
    storage = tmp_path / "storage"
    legacy_before = _read_or_none(_legacy_repo_pid())  # 现场可能已有历史残留，先记原值
    first = _start(tmp_path=tmp_path, storage=storage, name="first")
    try:
        pid_file = _pid_file(storage)
        assert pid_file.is_file(), f"pid 文件没有落在 STORAGE_ROOT 下：期望 {pid_file}"
        assert pid_file.read_text().strip() == str(first.pid), "pid 文件内容必须是这个实例的真实 pid"
        # 代码目录那份 pid 必须**内容不变**：既不能新建（改造前位置），也不能被改写。
        # 注意不能断言「不存在」——主仓本来就可能带历史残留（8180 之前启动的），
        # 断言不存在会让「本地有残留」直接假红，症状与本单要修的假红一模一样（二部测试 BUG-1）。
        assert _read_or_none(_legacy_repo_pid()) == legacy_before, (
            f"代码目录的 {_legacy_repo_pid()} 被改写了："
            f"before={legacy_before!r} after={_read_or_none(_legacy_repo_pid())!r}"
        )

        second = subprocess.run(
            [
                sys.executable,
                str(SRC_DIR / "backend_main.py"),
                "--config-dir",
                str(tmp_path / "first" / "config"),
            ],
            cwd=str(REPO_ROOT),
            env=_env(storage),
            capture_output=True,
            text=True,
            timeout=120,
        )
        combined = second.stdout + second.stderr
        assert second.returncode == 1, f"同 STORAGE_ROOT 的第二个实例必须退出码 1：\n{combined}"
        assert f"后端已在运行（PID {first.pid}）" in combined, (
            f"拒绝提示必须带**真实 PID** {first.pid}（否则人无法指认是谁占着）：\n{combined}"
        )
    finally:
        _stop(first)


def test_different_storage_root_runs_concurrently(tmp_path: Path) -> None:
    """不同 `STORAGE_ROOT` + 不同端口可并存 —— 改造前这条**必然失败**（同一份代码互斥）。"""
    first_storage = tmp_path / "storage-a"
    second_storage = tmp_path / "storage-b"
    first = _start(tmp_path=tmp_path, storage=first_storage, name="a")
    second = _start(tmp_path=tmp_path, storage=second_storage, name="b")
    try:
        assert first.poll() is None, "第一个实例不应因第二个启动而退出"
        assert second.poll() is None, "第二个实例应能与第一个并存"
        assert _pid_file(first_storage).read_text().strip() == str(first.pid)
        assert _pid_file(second_storage).read_text().strip() == str(second.pid), (
            "两个实例的 pid 文件必须各在自己 STORAGE_ROOT 下，不能互相覆盖"
        )
    finally:
        _stop(first)
        _stop(second)


def test_legacy_repo_pid_residue_does_not_break_the_new_location_case(tmp_path: Path, monkeypatch) -> None:
    """**回归用例（二部测试 BUG-1）**：代码目录已有历史残留时，本文件不得因此变红。

    老断言写的是「代码目录**不存在** run/backend.pid」，而主仓正好有一份历史残留，
    于是同一棵树「有残留 = 1 failed / 移走 = 全绿」—— 红绿只差有没有残留，与 #560 行为无关。

    正确判据是「代码目录那份 pid **内容没被改写**」。本用例把残留路径 monkeypatch 到 tmp 布局
    （不往真仓库写文件），在**有**残留的前提下跑一遍主线，断言残留原值不变。
    """
    mod = sys.modules[__name__]  # 本模块自身，用来把「代码目录」指到 tmp，别碰真仓库

    fake_legacy = tmp_path / "fake-repo" / "run" / "backend.pid"
    fake_legacy.parent.mkdir(parents=True)
    fake_legacy.write_text("38259")  # 历史残留：内容是别人的 pid
    monkeypatch.setattr(mod, "_legacy_repo_pid", lambda: fake_legacy)

    storage = tmp_path / "storage"
    proc = _start(tmp_path=tmp_path, storage=storage, name="residue")
    try:
        assert _pid_file(storage).read_text().strip() == str(proc.pid), (
            "有历史残留时，新 pid 仍必须落在 STORAGE_ROOT 下"
        )
        assert fake_legacy.read_text().strip() == "38259", "代码目录的残留 pid 不许被改写"
    finally:
        _stop(proc)
    assert not _pid_file(storage).exists(), "正常退出后应删掉自己的 pid"


@pytest.mark.skipif(os.geteuid() == 0, reason="root 不受文件权限限制，本判据在 root 下无意义")
def test_unreadable_pid_file_refuses_start_instead_of_silent_double_instance(tmp_path: Path) -> None:
    """**回归用例（二部测试 BUG-2）**：pid 文件存在但**读不了**时，不许当成「没有实例」放行。

    老实现把 `PermissionError` 归到「视为可启动」，权限卡在 pid 文件上时起第二实例会被放行 ——
    第一实例还活着、第二实例照跑 = 静默双实例，还会把别人的 pid 覆盖掉。

    权限取 **`0o200`（可写不可读）而不是 `0o000`**：`0o000` 时「写 pid」那一步也会失败，
    靠写路径的 fail-closed 就能挡住，这条用例会失去鉴别力（读路径删掉也照样绿）；
    只有「能写不能读」才精确打在「读失败被当成没有实例」这个 bug 上。
    """
    storage = tmp_path / "storage"
    first = _start(tmp_path=tmp_path, storage=storage, name="first")
    try:
        pid_file = _pid_file(storage)
        assert pid_file.is_file(), "第一个实例应先写出自己的 pid"
        os.chmod(pid_file, 0o200)  # 可写不可读：精确打在「读失败被当成没有实例」上
        try:
            second = subprocess.run(
                [
                    sys.executable,
                    str(SRC_DIR / "backend_main.py"),
                    "--config-dir",
                    str(tmp_path / "first" / "config"),
                ],
                cwd=str(REPO_ROOT),
                env=_env(storage),
                capture_output=True,
                text=True,
                timeout=120,
            )
        finally:
            os.chmod(pid_file, 0o600)
        combined = second.stdout + second.stderr
        assert second.returncode == 1, (
            f"pid 文件读不了时不许静默起第二个实例（必须退出码 1）：\n{combined}"
        )
        assert first.poll() is None, "第一个实例不应被影响"
        assert pid_file.read_text().strip() == str(first.pid), "第一实例的 pid 不许被覆盖"
        assert "backend.pid" in combined, f"报错必须指认文件：\n{combined}"
        assert "--ignore-pid" in combined, f"报错必须点出逃生口：\n{combined}"
        assert "Traceback" not in combined, f"不许抛裸 traceback：\n{combined}"
    finally:
        _stop(first)


# ── 二、`scripts/stop_backend.sh` 能停到新实例，也能兜住旧路径残留 ────────────

def test_stop_script_stops_instance_started_with_new_pid_location(tmp_path: Path) -> None:
    """按 `STORAGE_ROOT` 找到 `<STORAGE_ROOT>/.run/backend.pid` 并停掉进程。"""
    storage = tmp_path / "storage"
    proc = _start(tmp_path=tmp_path, storage=storage, name="svc")
    try:
        result = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "stop_backend.sh")],
            cwd=str(REPO_ROOT),
            env=_env(storage),
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert result.returncode == 0, f"stop_backend.sh 应成功：\n{result.stdout}{result.stderr}"
        assert f"PID {proc.pid}" in result.stdout, f"输出里应指认被停的 PID：\n{result.stdout}"
        proc.wait(timeout=30)
        assert proc.poll() is not None, "进程应已被停掉"
    finally:
        _stop(proc)


def test_stop_script_falls_back_to_legacy_repo_pid_path(tmp_path: Path) -> None:
    """旧路径残留（#560 之前启动的老实例）必须能停，且有明确提示。

    做法：在临时目录里复制一份 `scripts/stop_backend.sh`，构造「只有旧路径有 pid 文件」
    的目录布局 —— 脚本按自身位置推导 ROOT，所以复制品会以 tmp 目录为 ROOT，不会碰到真仓库。
    """
    fake_repo = tmp_path / "fake-repo"
    (fake_repo / "scripts").mkdir(parents=True)
    (fake_repo / "run").mkdir()
    shutil.copy2(REPO_ROOT / "scripts" / "stop_backend.sh", fake_repo / "scripts" / "stop_backend.sh")

    victim = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    try:
        (fake_repo / "run" / "backend.pid").write_text(str(victim.pid))

        result = subprocess.run(
            ["bash", str(fake_repo / "scripts" / "stop_backend.sh")],
            cwd=str(fake_repo),
            env=_env(tmp_path / "unused-storage"),
            capture_output=True,
            text=True,
            timeout=60,
        )

        combined = result.stdout + result.stderr
        assert result.returncode == 0, f"旧路径残留应被兜住（不能「明明在跑却停不掉」）：\n{combined}"
        assert "旧位置" in combined, f"走旧路径兜底时必须有明确提示：\n{combined}"
        victim.wait(timeout=30)
        assert victim.poll() is not None, "旧路径里的进程应被停掉"
    finally:
        if victim.poll() is None:
            victim.kill()
            victim.wait(timeout=10)


def test_stop_script_reports_stale_pid_file(tmp_path: Path) -> None:
    """pid 文件存在但进程已死：删掉残留并明确报「已不存在」，而不是报成功停止。"""
    fake_repo = tmp_path / "fake-repo-2"
    (fake_repo / "scripts").mkdir(parents=True)
    (fake_repo / "run").mkdir()
    shutil.copy2(REPO_ROOT / "scripts" / "stop_backend.sh", fake_repo / "scripts" / "stop_backend.sh")

    dead = subprocess.Popen([sys.executable, "-c", "pass"])
    dead.wait(timeout=30)
    stale = fake_repo / "run" / "backend.pid"
    stale.write_text(str(dead.pid))

    result = subprocess.run(
        ["bash", str(fake_repo / "scripts" / "stop_backend.sh")],
        cwd=str(fake_repo),
        env=_env(tmp_path / "unused-storage"),
        capture_output=True,
        text=True,
        timeout=60,
    )

    combined = result.stdout + result.stderr
    assert "已不存在" in combined, f"陈旧 pid 必须明说，不能假装停成功：\n{combined}"
    assert not stale.exists(), "陈旧 pid 文件应被清掉，否则下次仍会误导"


# ── 三、既有逃生口语义不变（--ignore-pid / 测试环境 / 桌面模式） ─────────────

def test_ignore_pid_writes_no_pid_file_and_allows_duplicate(tmp_path: Path) -> None:
    """`--ignore-pid`：不写 pid 文件，且同 STORAGE_ROOT 下也能起第二个（既有语义不变）。"""
    storage = tmp_path / "storage"
    first = _start(tmp_path=tmp_path, storage=storage, name="ign-1", extra_args=("--ignore-pid",))
    second = _start(tmp_path=tmp_path, storage=storage, name="ign-2", extra_args=("--ignore-pid",))
    try:
        assert first.poll() is None and second.poll() is None, "两个 --ignore-pid 实例应能并存"
        assert not _pid_file(storage).exists(), "--ignore-pid 不该写 pid 文件"
    finally:
        _stop(first)
        _stop(second)


def test_test_env_skips_pid_file(tmp_path: Path) -> None:
    """`TEAMAGENT_ENV=test`：不写 pid 文件（既有语义不变）。"""
    storage = tmp_path / "storage"
    proc = _start(
        tmp_path=tmp_path,
        storage=storage,
        name="envtest",
        env_overrides={"TEAMAGENT_ENV": "test"},
    )
    try:
        assert not _pid_file(storage).exists(), "测试环境下不该处理 pid 文件"
    finally:
        _stop(proc)


# ── 四、`.run` 不可用：**拒绝启动**（fail-closed，PM 01:31 裁决 / 事件 #3500 第 3 条） ──

@pytest.mark.skipif(os.geteuid() == 0, reason="root 不受目录权限限制，本判据在 root 下无意义")
def test_unwritable_dot_run_refuses_start_with_actionable_error(tmp_path: Path) -> None:
    """`<STORAGE_ROOT>/.run` 存在但不可写：**拒绝启动**（退出码 1），并给出可照着做的报错。

    为什么是 fail-closed 而不是「锁停用 + 继续跑」：`.run` 不可写但 `data/` 可写是完全可能的
    （权限粒度不同，或 `.run` 被占成普通文件）。此时继续跑 = 同一 STORAGE_ROOT 上两个实例写
    同一份库，数据损坏风险落在所有这类使用者；而拒绝启动的代价只是一次目录权限操作。
    只读 / 冻结数据场景的逃生口是显式 `--ignore-pid`（下一条用例钉住它仍然有效）。

    注意 `STORAGE_ROOT` 整体只读是**模拟不出来的**：日志目录 `logs/` 先于 pid 逻辑创建，
    会在更早的地方就 PermissionError（该失败与 pid 无关）。所以这里收窄到真实失败点。
    """
    storage = tmp_path / "storage"
    sub = tmp_path / "ro"
    sub.mkdir(parents=True, exist_ok=True)
    cfg_dir = _config_dir(sub, _migrated_db(sub), port=0)
    run_dir = storage / ".run"
    run_dir.mkdir(parents=True)
    os.chmod(run_dir, 0o500)
    try:
        result = subprocess.run(
            [sys.executable, str(SRC_DIR / "backend_main.py"), "--config-dir", str(cfg_dir)],
            cwd=str(REPO_ROOT),
            env=_env(storage),
            capture_output=True,
            text=True,
            timeout=180,
        )
        combined = result.stdout + result.stderr
        assert result.returncode == 1, f"`.run` 不可写必须拒绝启动（退出码 1）：\n{combined}"
        assert "已监听" not in combined, f"拒绝启动时不该已经开始监听：\n{combined}"
        assert str(run_dir) in combined, f"报错必须打印**实际路径**，否则人不知道改哪里：\n{combined}"
        assert "--ignore-pid" in combined, f"报错必须点出逃生口 --ignore-pid：\n{combined}"
        assert "Traceback" not in combined, f"不许抛裸 traceback 让人当崩溃看：\n{combined}"
        assert not (run_dir / "backend.pid").exists(), "拒绝启动时不该留下半截 pid 文件"
    finally:
        os.chmod(run_dir, 0o700)


@pytest.mark.skipif(os.geteuid() == 0, reason="root 不受目录权限限制，本判据在 root 下无意义")
def test_ignore_pid_still_starts_when_dot_run_unwritable(tmp_path: Path) -> None:
    """逃生口语义不变：显式 `--ignore-pid` 时**不再要求** `.run` 可写，直接放行（只读介质场景）。

    这是 fail-closed 的前提条件：拒绝启动必须留一条显式绕过路径，否则演示 / 冻结数据场景
    就完全起不来了。
    """
    storage = tmp_path / "storage"
    sub = tmp_path / "ro2"
    sub.mkdir(parents=True, exist_ok=True)
    cfg_dir = _config_dir(sub, _migrated_db(sub), port=0)
    run_dir = storage / ".run"
    run_dir.mkdir(parents=True)
    os.chmod(run_dir, 0o500)
    try:
        proc = subprocess.Popen(
            [
                sys.executable,
                str(SRC_DIR / "backend_main.py"),
                "--config-dir",
                str(cfg_dir),
                "--ignore-pid",
            ],
            cwd=str(REPO_ROOT),
            env=_env(storage),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            lines = _wait_for(proc, "已监听")
            combined = "".join(lines)
            assert any("已监听" in line for line in lines), (
                f"`--ignore-pid` 是只读场景的逃生口，必须能起：\n{combined}"
            )
            assert not (run_dir / "backend.pid").exists(), "`--ignore-pid` 不该写 pid 文件"
        finally:
            _stop(proc)
    finally:
        os.chmod(run_dir, 0o700)


@pytest.mark.skipif(os.geteuid() == 0, reason="root 不受目录权限限制，本判据在 root 下无意义")
def test_ensure_run_dir_aborts_with_exit_1_when_makedirs_fails(tmp_path: Path, monkeypatch, capsys) -> None:
    """`.run` **建不出来**（父目录只读）时：报错 + `sys.exit(1)`（fail-closed），不返回 False 硬撑。

    这条覆盖上一条到不了的分支（`makedirs` 本身失败，而不是目录存在但不可写）；用最小单测覆盖，
    因为要让真后端走到这里必须先过日志初始化，而日志初始化也要写 `STORAGE_ROOT`。
    """
    import backend_main

    readonly_parent = tmp_path / "readonly"
    readonly_parent.mkdir()
    os.chmod(readonly_parent, 0o500)
    target = readonly_parent / ".run"
    monkeypatch.setattr(backend_main.appPaths, "RUN_DIR", str(target))
    try:
        with pytest.raises(SystemExit) as excinfo:
            backend_main._ensure_run_dir()
        assert excinfo.value.code == 1, "pid 锁建不起来必须以退出码 1 结束"
        err = capsys.readouterr().err
        assert str(target) in err, f"必须打印实际路径：{err}"
        assert "--ignore-pid" in err, f"必须点出逃生口：{err}"
    finally:
        os.chmod(readonly_parent, 0o700)


def test_pid_path_occupied_by_directory_refuses_start(tmp_path: Path) -> None:
    """`.run/backend.pid` 被占成**目录**（写 pid 必失败）：同样拒绝启动（退出码 1），不抛裸 traceback。

    这条钉的是「目录可写但写 pid 文件失败」这个独立失败分支（check 阶段探权限过不了它）：
    fail-closed 不能只覆盖 `makedirs`，否则半截锁状态就漏成双实例。
    """
    storage = tmp_path / "storage"
    sub = tmp_path / "occupied"
    sub.mkdir(parents=True, exist_ok=True)
    cfg_dir = _config_dir(sub, _migrated_db(sub), port=0)
    run_dir = storage / ".run"
    run_dir.mkdir(parents=True)
    (run_dir / "backend.pid").mkdir()  # 占成目录，open(..., "w") 必失败

    result = subprocess.run(
        [sys.executable, str(SRC_DIR / "backend_main.py"), "--config-dir", str(cfg_dir)],
        cwd=str(REPO_ROOT),
        env=_env(storage),
        capture_output=True,
        text=True,
        timeout=180,
    )
    combined = result.stdout + result.stderr
    assert result.returncode == 1, f"写不了 pid 文件必须拒绝启动（退出码 1）：\n{combined}"
    assert "已监听" not in combined, f"拒绝启动时不该已经开始监听：\n{combined}"
    assert "backend.pid" in combined, f"报错必须指认具体文件：\n{combined}"
    assert "--ignore-pid" in combined, f"报错必须点出逃生口：\n{combined}"
    assert "Traceback" not in combined, f"不许抛裸 traceback：\n{combined}"


def test_remove_pid_keeps_dot_run_directory_and_other_files(tmp_path: Path, monkeypatch) -> None:
    """清理只删 `.run/backend.pid`，**不许整个删掉 `.run` 目录**（任务事件 #3500 第 4 条）。

    理由：`.run` 是运行时目录，将来会放 pid 以外的文件（锁、socket 等）；清场时顺手 rmtree
    会把别人的东西一起带走。这条判据只盯「删一个文件」这一个可观察事实。
    """
    import backend_main

    run_dir = tmp_path / "storage" / ".run"
    run_dir.mkdir(parents=True)
    (run_dir / "backend.pid").write_text("12345")
    sentinel = run_dir / "keep.me"
    sentinel.write_text("keep")

    monkeypatch.setattr(backend_main.appPaths, "RUN_DIR", str(run_dir))
    monkeypatch.setattr(backend_main, "_skip_pid_handling", lambda ignore_pid=False: False)

    backend_main._remove_pid()

    assert not (run_dir / "backend.pid").exists(), "pid 文件应被删掉"
    assert run_dir.is_dir(), "只删 pid 文件，.run 目录必须保留"
    assert sentinel.read_text() == "keep", ".run 下的其它运行时文件不许被顺带删除"
