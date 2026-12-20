from util.llmApiUtil import OpenAIMessage, OpenAIRequest, OpenAIUsage, OpenaiApiRole
from util.llmApiUtil import client as llm_client


def test_cache_injection_points_cover_system_and_last_message():
    assert llm_client._CACHE_INJECTION_POINTS == [
        {"location": "message", "role": "system"},
        {"location": "message", "index": -1},
    ]



def test_openai_usage_normalizes_legacy_cache_fields_into_prompt_cache_usage():
    usage = OpenAIUsage.model_validate({
        "prompt_tokens": 100,
        "completion_tokens": 20,
        "total_tokens": 120,
        "prompt_tokens_details": {
            "cached_tokens": 75,
            "cache_creation_tokens": 30,
        },
        "cache_creation_input_tokens": 30,
        "cache_read_input_tokens": 75,
    })

    assert usage.prompt_cache_usage is not None
    assert usage.prompt_cache_usage.cached_tokens == 75
    assert usage.prompt_cache_usage.cache_write_tokens == 30


def test_openai_usage_keeps_none_distinct_from_zero_for_cached_tokens():
    usage = OpenAIUsage.model_validate({
        "prompt_tokens": 100,
        "completion_tokens": 20,
        "total_tokens": 120,
        "cache_creation_input_tokens": 30,
        "cache_read_input_tokens": 0,
    })

    assert usage.prompt_cache_usage is not None
    assert usage.prompt_cache_usage.cached_tokens == 0
    assert usage.prompt_cache_usage.cache_write_tokens == 30


def test_openai_usage_normalizes_anthropic_cache_read_tokens_into_cached_tokens():
    usage = OpenAIUsage.model_validate({
        "prompt_tokens": 100,
        "completion_tokens": 20,
        "total_tokens": 120,
        "cache_creation_input_tokens": 30,
        "cache_read_input_tokens": 55,
    })

    assert usage.prompt_cache_usage is not None
    assert usage.prompt_cache_usage.cached_tokens == 55
    assert usage.prompt_cache_usage.cache_write_tokens == 30


async def test_send_request_stream_sets_include_usage_for_openai(monkeypatch):
    captured = {}

    class _EmptyStream(llm_client.CustomStreamWrapper):
        def __init__(self):
            pass

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    async def _fake_acompletion(**kwargs):
        captured.update(kwargs)
        return _EmptyStream()

    monkeypatch.setattr(llm_client.litellm, "acompletion", _fake_acompletion)
    monkeypatch.setattr(
        llm_client.litellm,
        "stream_chunk_builder",
        lambda **kwargs: llm_client.ModelResponse(
            id="resp-1",
            model="deepseek-v4.1-flash",
            choices=[{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            usage={"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
        ),
    )

    req = OpenAIRequest(
        model="deepseek-v4.1-flash",
        messages=[OpenAIMessage(role=OpenaiApiRole.USER, content="hi")],
    )
    await llm_client.send_request_stream(
        req,
        url="http://127.0.0.1:6722/llm/v1",
        api_key="test-key",
        custom_llm_provider="openai",
    )

    assert captured["stream"] is True
    assert captured["stream_options"] == {"include_usage": True}
