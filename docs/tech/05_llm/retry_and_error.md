# LLM 重试机制与错误分类

本文档介绍了 TeamAgent 底层在调用大模型 API 时的异常分类与重试策略。相关代码主要位于 `src/service/llmService/llmErrorClassifier.py` 与 `src/service/llmService/core.py`。

## 1. 错误分类 (Error Classification)

由于不同的模型供应商返回的错误代码和异常类型可能各不相同，系统底层通过统一的 `classify_llm_error` 函数将 `litellm` 抛出的具体异常抽象为统一的 `LlmErrorCategory` 枚举。

### 1.1 核心分类列表

| LlmErrorCategory | 对应异常/情况 | 是否重试 | 说明 |
| :--- | :--- | :--- | :--- |
| `CONTEXT_WINDOW` | `ContextWindowExceededError` 或文本匹配 | 否 | 上下文超长，超出模型支持的最大 Token 限制。 |
| `AUTH_ERROR` | `AuthenticationError`, `PermissionDeniedError` | 否 | 认证失败或 API Key 无权限访问该模型。 |
| `CONTENT_POLICY` | `ContentPolicyViolationError` | 否 | 触发服务商的安全或内容审核拦截。 |
| `INVALID_REQUEST`| `BadRequestError`, `InvalidRequestError` | 否 | 参数错误或非法的请求体（如不支持的特定参数组合）。 |
| `RATE_LIMITED` | `RateLimitError` | **是** | 触发频控或并发限制。 |
| `SERVER_ERROR` | `InternalServerError`, `ServiceUnavailableError` | **是** | 上游供应商服务端崩溃或服务不可用。 |
| `NETWORK_ERROR` | `APIConnectionError`, `Timeout` | **是** | 本地网络连接失败、DNS 问题或请求超时。 |
| `UNKNOWN` | 其他所有未分类的 Exception | **是** | 兜底的未知错误。 |

### 1.2 针对特定服务商的上下文超长处理

部分兼容 OpenAI 格式的服务商（如 DeepSeek 等），在遇到上下文超长时并不会返回标准错误码，而是抛出 400 `BadRequestError` 或其他非标准异常。
为了精准识别，分类器内置了关键字探测逻辑（`_CONTEXT_WINDOW_KEYWORDS`，包含 `"context_length_exceeded"`, `"maximum context length"`, `"prompt is too long"`, `"too many tokens"`, `"context window"`, `"max_tokens"`, `"token limit"` 等）：
- 若异常类型为 `BadRequestError` 或 `InvalidRequestError`，且报错文本命中关键字，强制归类为 `CONTEXT_WINDOW`（否则归为 `INVALID_REQUEST`）。
- 对于**所有未命中前面显式分类的其他异常**，分类器末尾还会执行同样的关键字兜底匹配：命中则归类为 `CONTEXT_WINDOW`，未命中才归类为 `UNKNOWN`。

这样即可避免上下文超长落入无效的重试循环，并在上层触发历史记录自动压缩机制。

---

## 2. 自动重试策略 (Retry Logic)

针对标记为 **可重试 (Retryable)** 的错误（`RATE_LIMITED`, `SERVER_ERROR`, `NETWORK_ERROR`, `UNKNOWN`），底层 `_send_with_retry` 实现了带指数退避的自动重试策略。

### 2.1 重试参数

- **重试次数配置**：可通过 `setting.availability_config.retry_count` 配置，默认 `7`，合法范围 `0..20`（`0` 表示不重试）。
- **总尝试次数**：`total_attempts = retry_count + 1`（默认 8 次：1 次初始请求 + 7 次重试）。
- **重试间隔秒数**：`_INFER_RETRY_DELAYS_SECONDS = (2, 4, 8, 16, 32, 32, 32)`。

即第一次失败后等待 2 秒，第二次等待 4 秒，依此类推；当 `retry_count` 超过序列长度时，后续重试等待时间同样封顶在 32 秒。

### 2.2 重试状态广播

在重试的等待和执行期间，底层会通过回调抛出状态事件（`InferRequestStatusEvent`），事件包含：
- 当前重试的轮次（`attempt`）
- 等待的秒数（`retry_delay_seconds`）
- 具体的错误信息（`error_message`）

上层的 Agent 框架或 UI 监听该状态后，可以向前端广播（例如 `RETRY_SCHEDULED` 会在界面上展示“遇到错误正在重试，等待 x 秒...”），保证对用户侧的透明度和进度感知。
