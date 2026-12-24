"""Go `llm_mock_server` 子进程驱动，供 `tests/real/` 场景测试使用。

与已随 #701 移除的 `tests/mock_llm_server.py`（in-process Tornado）的区别：
- 不起 Python mock，而是拉起发布的 `mock-server serve --config <生成的 server.yaml>`；
- 响应剧本由受版本控制的 YAML 声明式表达（`mock/scripts/*.yaml`），不再由测试代码
  `set_mock_response()` 逐条推队列；round 由请求历史里的模型输出数定位；
- 起停日志、PID、端口归属（监听 socket 的 owner 进程）都打到 logger，且端口归属会被
  **断言**：若 19876+offset 的监听进程不是本次拉起的 Go 进程，直接报错，避免
  「以为换了驱动、实际还是 Python mock 在应答」这类假绿。

二进制来源：**GitHub Release 资产**（不在本地/容器内编译）。`alexazhou/llm_mock_server`
的「最新发布」Release 带四平台资产（`mock-server-linux-amd64` / `mock-server-linux-arm64` /
`mock-server-darwin-arm64` / `mock-server-windows-amd64.exe`）。CI（以及本地）用
`bash scripts/fetch_mock_server.sh` 取：它按 `published_at` 挑最新发布、按 uname 自动选
资产（也可用 `MOCK_SERVER_ASSET` 指定），装到 `<仓库根>/mock-server`（已 gitignore）并冒烟；
本地已有该可执行文件时脚本直接跳过获取（要重新拉设 `MOCK_SERVER_FORCE_FETCH=1`）。
`resolve_binary()` 的查找顺序：`TEAMAGENT_LLM_MOCK_BIN` → `<仓库根>/mock-server` → PATH。
把路径交给环境变量 `TEAMAGENT_LLM_MOCK_BIN`；可选 `TEAMAGENT_LLM_MOCK_SHA256`
用来 pin 期望的 sha256（不设则只校验「运行中的 exe == 指定的二进制」）。
"""
import hashlib
import json
import logging
import os
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

MOCK_LLM_HOST = "127.0.0.1"
_HEALTH_PATH = "/health.json"
_ENV_BIN = "TEAMAGENT_LLM_MOCK_BIN"
_ENV_SHA = "TEAMAGENT_LLM_MOCK_SHA256"
_ENV_TAG = "TEAMAGENT_LLM_MOCK_TAG"
_OPENAI_PATH = "/v1/chat/completions"
_ANTHROPIC_PATH = "/v1/messages"
_READY_TIMEOUT = 15.0
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_DEFAULT_LOCAL_BIN = os.path.join(_REPO_ROOT, "mock-server")

logger = logging.getLogger("tests.go_mock")


def _say(message: str) -> None:
    """关键证据同时打到 stdout（pytest -s 可见）与日志，避免被日志级别过滤掉。"""
    print(message, flush=True)
    logger.info(message)


def get_go_mock_url(script_id: str, port: int, protocol: str = "openai") -> str:
    """剧本的协议 URL：由 Go server 根据剧本 id 固定生成。"""
    path = _ANTHROPIC_PATH if protocol == "anthropic" else _OPENAI_PATH
    return f"http://{MOCK_LLM_HOST}:{port}/mock/{script_id}{path}"


def resolve_binary() -> str:
    """定位发布的 mock-server 二进制，找不到就给出可执行的修法（下载，不本地构建）。"""
    env_value = os.environ.get(_ENV_BIN)
    if env_value:
        if not (os.path.isfile(env_value) and os.access(env_value, os.X_OK)):
            raise RuntimeError(
                f"{_ENV_BIN}={env_value} 不是可执行文件；请确认已从 Release 资产下载并 chmod +x：\n"
                f"  {download_hint()}"
            )
        return env_value
    if os.path.isfile(_DEFAULT_LOCAL_BIN) and os.access(_DEFAULT_LOCAL_BIN, os.X_OK):
        return _DEFAULT_LOCAL_BIN
    found = shutil.which("mock-server")
    if found:
        return found
    raise RuntimeError(
        f"未找到 mock-server 可执行文件：请设置 {_ENV_BIN}（或运行 bash scripts/fetch_mock_server.sh 装到 {_DEFAULT_LOCAL_BIN}）。\n"
        f"  {download_hint()}"
    )


def download_hint(tag: str | None = None) -> str:
    """给出「从 GitHub Release 下载二进制」的可复制命令（不在本地/容器内编译）。"""
    tag = tag or os.environ.get(_ENV_TAG) or "<最新发布的 tag>"
    return (
        f"bash scripts/fetch_mock_server.sh   # 推荐：按平台取「最新发布」资产（tag 如 {tag}）\n"
        "  或手动：\n"
        "  gh release list -R alexazhou/llm_mock_server --limit 5   # 选最新发布的 tag\n"
        f"  gh release download {tag} -R alexazhou/llm_mock_server "
        "-p mock-server-linux-amd64 -D /tmp/mock-artifact --clobber\n"
        "  install -m 0755 /tmp/mock-artifact/mock-server-linux-amd64 /usr/local/bin/mock-server\n"
        f"  export {_ENV_BIN}=/usr/local/bin/mock-server"
    )


def sha256_file(path: str) -> str:
    """流式计算文件 sha256（二进制几 MB，读一遍即可）。"""
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _no_proxy_urlopen(request: urllib.request.Request, timeout: float):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return opener.open(request, timeout=timeout)


def _wait_port_released(host: str, port: int, timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                s.bind((host, port))
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"端口 {host}:{port} 在 {timeout}s 内未释放，可能有残留 mock 进程")


def _listen_inodes(port: int) -> set:
    """从 /proc/net/tcp{,6} 取处于 LISTEN(0A) 且本地端口为 port 的 socket inode。"""
    inodes = set()
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                lines = fh.read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            fields = line.split()
            if len(fields) < 10:
                continue
            local, state, inode = fields[1], fields[3], fields[9]
            if state != "0A":
                continue
            try:
                local_port = int(local.rsplit(":", 1)[1], 16)
            except (IndexError, ValueError):
                continue
            if local_port == port:
                inodes.add(inode)
    return inodes


def _pids_owning(inodes: set) -> list:
    """扫描 /proc/<pid>/fd，返回持有这些 socket inode 的 pid 列表。"""
    pids = []
    if not inodes:
        return pids
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        fd_dir = f"/proc/{name}/fd"
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink(f"{fd_dir}/{fd}")
            except OSError:
                continue
            if target.startswith("socket:[") and target[8:-1] in inodes:
                pids.append(int(name))
                break
    return sorted(pids)


def _describe_pid(pid: int) -> str:
    exe = ""
    try:
        exe = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        pass
    cmdline = ""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            cmdline = fh.read().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
    except OSError:
        pass
    return f"pid={pid} exe={exe or '?'} cmdline={cmdline or '?'}"


def _lsof_owner_pids(port: int) -> list:
    """/proc 不可用时的兜底（macOS 本地手工跑）：用 lsof 查监听进程。"""
    if shutil.which("lsof") is None:
        return []
    try:
        out = subprocess.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    return sorted({int(line) for line in out.stdout.split() if line.isdigit()})


def listening_owner_pids(port: int) -> list:
    """返回监听该端口的进程 pid 列表；无法取证时返回空列表。"""
    if os.path.isdir("/proc/net"):
        return _pids_owning(_listen_inodes(port))
    return _lsof_owner_pids(port)


class GoMockServer:
    """`llm_mock_server serve` 子进程的生命周期封装。"""

    def __init__(self, port: int, mock_dir: str, script_id: str):
        self.port: int = port
        self.mock_dir: str = os.path.abspath(mock_dir)
        self.script_id: str = script_id
        self.binary: str = None
        self.binary_sha256: str = None
        self.exe_path: str = None
        self.exe_sha256: str = None
        self.proc: subprocess.Popen = None
        self._work_dir: str = None
        self._config_path: str = None
        self.log_path: str = f"/tmp/go-llm-mock-{port}.log"

    # ---------------------------------------------------------------- start
    def start(self) -> None:
        self.binary = resolve_binary()
        scripts_dir = os.path.join(self.mock_dir, "scripts")
        if not os.path.isdir(scripts_dir):
            raise RuntimeError(f"剧本目录不存在：{scripts_dir}")
        self._work_dir = tempfile.mkdtemp(prefix=f"go-llm-mock-{self.port}-")
        self._config_path = os.path.join(self._work_dir, "server.yaml")
        with open(self._config_path, "w", encoding="utf-8") as fh:
            fh.write(
                "version: 1\n"
                f"listen: {MOCK_LLM_HOST}:{self.port}\n"
                f"scripts_dir: {scripts_dir}\n"
            )
        self.binary_sha256 = sha256_file(self.binary)
        _say(f"[go-mock] binary: {self.binary} sha256={self.binary_sha256}")
        expected_sha = os.environ.get(_ENV_SHA)
        if expected_sha and expected_sha.strip().lower() != self.binary_sha256:
            raise RuntimeError(
                f"{_ENV_SHA}={expected_sha} 与实际产物不一致（实际 {self.binary_sha256}）：{self.binary}"
            )
        cmd = [self.binary, "serve", "--config", self._config_path]
        _say(f"[go-mock] start: {' '.join(cmd)} (cwd={self.mock_dir}, log={self.log_path})")
        log_file = open(self.log_path, "wb")
        self.proc = subprocess.Popen(cmd, stdout=log_file, stderr=subprocess.STDOUT, cwd=self.mock_dir)
        log_file.close()
        _say(f"[go-mock] pid={self.proc.pid} port={self.port} script={self.script_id}")
        self._wait_ready()
        self._assert_port_owner()
        self._assert_binary_identity()

    def _wait_ready(self) -> None:
        url = f"http://{MOCK_LLM_HOST}:{self.port}{_HEALTH_PATH}"
        deadline = time.time() + _READY_TIMEOUT
        last_error = None
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(
                    f"go mock 进程提前退出（code={self.proc.returncode}）\n{self.log_tail()}"
                )
            try:
                request = urllib.request.Request(url, method="GET")
                with _no_proxy_urlopen(request, timeout=1.0) as resp:
                    if resp.status == 200:
                        body = json.loads(resp.read().decode("utf-8") or "{}")
                        _say(f"[go-mock] ready: GET {url} -> 200 {json.dumps(body, ensure_ascii=False)}")
                        return
            except Exception as exc:  # 启动窗口内的连接失败属正常
                last_error = exc
            time.sleep(0.05)
        raise RuntimeError(f"go mock 在 {_READY_TIMEOUT}s 内未就绪（{url}）：{last_error}\n{self.log_tail()}")

    def _assert_port_owner(self) -> None:
        """断言监听端口的进程就是本次拉起的 Go 进程（防「假换驱动」）。"""
        pids = listening_owner_pids(self.port)
        detail = "; ".join(_describe_pid(pid) for pid in pids) if pids else "(无法获取端口 owner 进程)"
        _say(f"[go-mock] port {self.port} LISTEN owner: {detail}")
        if not pids:
            logger.warning("[go-mock] 端口 owner 取证失败（/proc 与 lsof 都不可用），跳过归属断言")
            return
        if self.proc.pid not in pids:
            raise RuntimeError(
                f"端口 {self.port} 的监听进程不是本次拉起的 go mock（mock pid={self.proc.pid}，"
                f"实际 owner={detail}）"
            )

    def _assert_binary_identity(self) -> None:
        """断言运行中进程的可执行文件就是下载来的那个产物（防容器里遗留旧二进制）。"""
        exe_link = f"/proc/{self.proc.pid}/exe"
        try:
            self.exe_path = os.readlink(exe_link)
        except OSError:
            _say(f"[go-mock] 无法读取 {exe_link}，跳过 exe 身份断言")
            return
        if not os.path.isfile(self.exe_path):
            _say(f"[go-mock] {exe_link} -> {self.exe_path} 不可读，跳过 exe 身份断言")
            return
        self.exe_sha256 = sha256_file(self.exe_path)
        _say(
            f"[go-mock] running exe: {exe_link} -> {self.exe_path}"
            f" sha256={self.exe_sha256} (下载物 sha256={self.binary_sha256})"
        )
        if self.exe_sha256 != self.binary_sha256:
            raise RuntimeError(
                f"运行中进程的 exe（{self.exe_path}, sha256={self.exe_sha256}）"
                f"与指定产物（{self.binary}, sha256={self.binary_sha256}）不一致"
            )

    # --------------------------------------------------------------- admin API
    def _admin_json(self, method: str, path: str, body: dict | None = None, timeout: float = 5.0):
        """`/_test/*` 管理接口的 JSON 调用封装：非 2xx 时把服务端返回的错误码与消息带进来。"""
        url = f"http://{MOCK_LLM_HOST}:{self.port}{path}"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with _no_proxy_urlopen(request, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8") or "{}"
        except urllib.error.HTTPError as exc:  # 管理接口的 4xx 是语义结果，带上原文便于定位
            raw = exc.read().decode("utf-8", "replace")
            raise RuntimeError(f"{method} {url} -> {exc.code}: {raw}") from exc
        return json.loads(raw)

    def inject(self, responses: list[dict], script_id: str | None = None) -> dict:
        """给剧本预置注入响应（FIFO，该剧本的下一个请求先消费它们）。

        `responses` 是「剧本 output」的形状；push 时走与剧本相同的编译与静态校验，
        不合法会当场 400（抛 RuntimeError 带服务端错误码）。
        """
        return self._admin_json(
            "POST",
            "/_test/inject.json",
            {"script_id": script_id or self.script_id, "responses": responses},
        )

    def inject_queues(self) -> dict:
        """读注入队列状态：`{script_id: {"pending": N}}`（空队列不列出）。"""
        data = self._admin_json("GET", "/_test/inject.json")
        return {name: entry.get("pending", 0) for name, entry in (data.get("queues") or {}).items()}

    def clear_inject(self, script_id: str | None = None) -> dict:
        """清空某个剧本的注入队列（默认本测试类的剧本）。"""
        return self._admin_json(
            "DELETE", f"/_test/inject.json?script_id={urllib.parse.quote(script_id or self.script_id)}"
        )

    def raise_signal(self, name: str, payload=None) -> dict:
        """往 mock 里发一个带 payload 的命名信号（剧本的 `wait.signal` 会消费它）。"""
        body: dict = {}
        if payload is not None:
            body["payload"] = payload
        return self._admin_json("POST", f"/_test/signals/{urllib.parse.quote(name)}.json", body)

    def signals(self) -> dict:
        """读信号状态：`{name: pending}`（只列有待消费 payload 的名字）。"""
        data = self._admin_json("GET", "/_test/signals.json")
        return {name: entry.get("pending", 0) for name, entry in (data.get("signals") or {}).items()}

    def clear_signal(self, name: str) -> dict:
        """清空一个信号的待消费 payload。"""
        return self._admin_json("DELETE", f"/_test/signals/{urllib.parse.quote(name)}.json")

    def reset_runtime(self) -> dict:
        """全清注入队列与信号（夹具 teardown 用）。"""
        return self._admin_json("POST", "/_test/runtime/reset.json", {})

    def requests(self, timeout: float = 3.0) -> list[dict]:
        """读 capture 窗口里的请求记录（按 sequence 升序）。"""
        url = f"http://{MOCK_LLM_HOST}:{self.port}/_test/requests"
        with _no_proxy_urlopen(urllib.request.Request(url, method="GET"), timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "[]")

    def counter(self, script_id: str | None = None, timeout: float = 3.0) -> dict:
        """读某个剧本的计数视图：`{"counts": {...}, "active_requests": N}`。"""
        url = (
            f"http://{MOCK_LLM_HOST}:{self.port}"
            f"/_test/scripts/{urllib.parse.quote(script_id or self.script_id)}/counter.json"
        )
        with _no_proxy_urlopen(urllib.request.Request(url, method="GET"), timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")

    def wait_requests(self, predicate, timeout: float = 5.0, interval: float = 0.05) -> list[dict]:
        """轮询 `/_test/requests` 直到 `predicate(records)` 为真；超时返回最后一次读数。

        给「等某次 LLM 请求到达」的场景用（替代 python mock 的 `/consume_log` 等待）。
        """
        deadline = time.time() + timeout
        records = self.requests()
        while time.time() < deadline:
            if predicate(records):
                return records
            time.sleep(interval)
            records = self.requests()
        return records

    # ----------------------------------------------------------------- stop
    def _report_capture(self) -> None:
        """打印 capture 窗口里的请求摘要：哪一次请求落在哪个 round、命中了哪个 output。

        这是「场景↔剧本对应关系」的现场证据：output_count 是 round 定位依据，
        output_index 是本轮选中的候选序号（0=Alice 分支，1=Bob 分支）。
        """
        url = f"http://{MOCK_LLM_HOST}:{self.port}/_test/requests"
        try:
            request = urllib.request.Request(url, method="GET")
            with _no_proxy_urlopen(request, timeout=3.0) as resp:
                if resp.status != 200:
                    _say(f"[go-mock] capture: GET {url} -> {resp.status}")
                    return
                records = json.loads(resp.read().decode("utf-8") or "[]")
        except Exception as exc:  # 取证失败不改变测试结论，但必须显式说明
            _say(f"[go-mock] capture 读取失败（{url}）：{exc}")
            return
        _say(f"[go-mock] capture: {len(records)} 次请求（按到达顺序）")
        for rec in records:
            _say(
                "[go-mock]   seq={seq} count={count} output_count={oc} round={rnd}"
                " output_index={oi} result={res} url={url}".format(
                    seq=rec.get("sequence"),
                    count=rec.get("request_count"),
                    oc=rec.get("output_count"),
                    rnd=rec.get("round_index"),
                    oi=rec.get("output_index"),
                    res=rec.get("result"),
                    url=rec.get("url"),
                )
            )

    def log_tail(self, lines: int = 40) -> str:
        try:
            with open(self.log_path, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read().splitlines()
        except OSError:
            return "(无 go mock 日志)"
        return "\n".join(content[-lines:])

    def stop(self) -> None:
        if self.proc is not None:
            proc = self.proc
            # 先取证再停进程：capture 窗口随进程消失
            if proc.poll() is None:
                self._report_capture()
            self.proc = None
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    logger.warning("[go-mock] terminate 超时，改用 kill")
                    proc.kill()
                    proc.wait(timeout=5)
            _say(f"[go-mock] stopped: pid={proc.pid} exit={proc.returncode}")
        tail = self.log_tail()
        if tail:
            logger.info("[go-mock] log tail (%s):\n%s", self.log_path, tail)
        if self._work_dir and os.path.isdir(self._work_dir):
            shutil.rmtree(self._work_dir, ignore_errors=True)
        self._work_dir = None
        self._config_path = None
        _wait_port_released(MOCK_LLM_HOST, self.port, timeout=5.0)
