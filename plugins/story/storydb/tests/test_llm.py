"""LLM 契约：FakeLLM、DeepSeek payload、tier、重试与缺 key。"""
from __future__ import annotations

import http.client
import json
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from storydb.config import load_config
from storydb.errors import LLMOutputError, LLMRequestError
from storydb.extract.runner import TaskRunner, parse_json_text
from storydb.llm import DeepSeekLLM, FakeLLM, LLMRequest
from storydb.llm.base import LLMResponse
from storydb.llm.request_options import configure_request
from storydb.prompts import PromptRegistry
from storydb.types import BuildOptions, Usage


def _request(task: str = "judge.causality") -> LLMRequest:
    return LLMRequest(
        task=task,
        messages=({"role": "system", "content": "system"}, {"role": "user", "content": "user"}),
    )


def test_request_options_match_provider_contracts():
    payload = {"max_tokens": 2000, "temperature": 0.2}
    configure_request(payload, "openai", "high")
    assert payload == {"max_completion_tokens": 2000, "reasoning_effort": "high"}

    payload = {"response_format": {"type": "json_object"}}
    configure_request(payload, "qwen", "low")
    assert payload == {"enable_thinking": True, "reasoning_effort": "low"}

    payload = {}
    configure_request(payload, "glm", "none")
    assert payload == {"thinking": {"type": "disabled"}}


class FakeLLMTest(unittest.TestCase):
    def test_returns_json_and_records_calls(self):
        fake = FakeLLM({"x": [{"a": 1}, "second"]})
        first = fake.complete(_request("x"))
        second = fake.complete(_request("x"))
        self.assertEqual(json.loads(first.text), {"a": 1})
        self.assertEqual(second.text, "second")
        self.assertEqual(len(fake.calls), 2)
        self.assertEqual(len(fake.requests_for("x")), 2)

    def test_missing_queue(self):
        fake = FakeLLM()
        with self.assertRaises(Exception):
            fake.complete(_request("x"))


class RunnerFinishReasonTest(unittest.TestCase):
    def _runner(self, fake: FakeLLM) -> TaskRunner:
        return TaskRunner(
            llm=fake,
            prompts=PromptRegistry(),
            options=BuildOptions(max_repair_attempts=2),
        )

    def test_length_triggers_repair_with_clear_message(self):
        fake = FakeLLM(
            {
                "extract.parse": [
                    LLMResponse(
                        text='{"address_terms":',
                        usage=Usage(completion_tokens=8000),
                        finish_reason="length",
                    ),
                    LLMResponse(text='{"entities": [], "beats": [], "beat_entities": []}', finish_reason="stop"),
                ]
            }
        )
        data = self._runner(fake).run(
            "extract.parse", {"text": "原文", "entities": []}
        )
        self.assertEqual(data, {"entities": [], "beats": [], "beat_entities": []})
        second = fake.requests_for("extract.parse")[1]
        history = "\n".join(message["content"] for message in second.messages)
        self.assertIn("被截断", history)
        self.assertNotIn('{"address_terms":', history)

    def test_length_exhausted_reports_max_tokens(self):
        fake = FakeLLM(
            {
                "extract.parse": [
                    LLMResponse(
                        text='{"address_terms":',
                        usage=Usage(completion_tokens=8000),
                        finish_reason="length",
                    )
                ]
                * 3
            }
        )
        with self.assertRaises(LLMOutputError) as ctx:
            self._runner(fake).run(
                "extract.parse", {"text": "原文", "entities": []}
            )
        self.assertIn("max_tokens", ctx.exception.message)

    def test_invalid_provider_output_is_retried(self):
        fake = FakeLLM(
            {"extract.parse": [
                LLMOutputError("LLM 响应缺少 choices[0].message"),
                {"entities": [], "beats": [], "beat_entities": []},
            ]}
        )
        self.assertEqual(self._runner(fake).run("extract.parse", {})["beats"], [])
        history = fake.requests_for("extract.parse")[1].messages
        self.assertIn("缺少 choices", history[-1]["content"])
        self.assertNotIn("assistant", [message["role"] for message in history])


class ParseJSONTest(unittest.TestCase):
    def test_extracts_fenced_and_unfenced_json_with_surrounding_text(self):
        self.assertEqual(
            parse_json_text('<think>草案 {"draft": 1}</think>\n[说明]\n```json\n{"answer": 2}\n```\n已完成。'),
            {"answer": 2},
        )
        self.assertEqual(
            parse_json_text('结果如下：{"text": "右括号 }"}。附注 {无须输出}'),
            {"text": "右括号 }"},
        )

    def test_does_not_use_partial_output_or_reasoning_as_the_answer(self):
        with self.assertRaises(ValueError):
            parse_json_text('{"incomplete": [{"nested": 1}')
        with self.assertRaisesRegex(ValueError, "只返回了推理"):
            parse_json_text('<think>{"draft": 1}')


class DeepSeekLLMTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="storydb-llm-"))
        self.cfg = load_config(environ={}, cwd=self.tmp)

    def test_missing_key_fails_at_request_time(self):
        llm = DeepSeekLLM(self.cfg)
        with self.assertRaises(LLMRequestError) as ctx:
            llm.complete(_request())
        self.assertFalse(ctx.exception.details["retryable"])

    def test_null_content_preserves_length_finish_reason(self):
        response = DeepSeekLLM._parse(
            {"choices": [{"message": {"content": None}, "finish_reason": "length"}]},
            model="test", tier="deep", task="template.instantiate",
        )
        self.assertEqual(response.text, "")
        self.assertEqual(response.finish_reason, "length")

    def test_payload_uses_task_tier_and_json_mode(self):
        llm = DeepSeekLLM(self.cfg, api_key="secret", base_url="https://example.test")
        captured = {}

        def fake_post(url, payload, timeout):
            captured.update(url=url, payload=payload, timeout=timeout)
            return {
                "choices": [
                    {"message": {"content": '{"ok": true}'}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7},
            }

        llm._post = fake_post  # type: ignore[method-assign]
        response = llm.complete(_request("extract.parse"))
        self.assertEqual(captured["url"], "https://example.test/chat/completions")
        self.assertEqual(captured["payload"]["model"], "deepseek-flash")
        self.assertEqual(captured["payload"]["max_tokens"], 32000)
        self.assertEqual(captured["payload"]["response_format"], {"type": "json_object"})
        self.assertEqual(captured["payload"]["messages"][0]["role"], "system")
        self.assertEqual(response.usage.total_tokens, 7)
        self.assertEqual(response.tier, "deep")
        self.assertEqual(response.finish_reason, "stop")
        self.assertEqual(llm.max_tokens_for("judge.chapters"), 8000)
        self.assertEqual(llm.max_tokens_for("judge.causality"), 32000)
        self.assertEqual(llm.max_tokens_for("extract.parse"), 32000)

    def test_official_deepseek_templates_get_a_larger_output_budget(self):
        llm = DeepSeekLLM(self.cfg, api_key="secret", provider="deepseek")
        with mock.patch.object(llm, "_post", return_value={"choices": [{"message": {"content": "{}"}}]}) as post:
            for task in ("template.instantiate", "template.diagnose"):
                llm.complete(_request(task))
                _, payload, timeout = post.call_args.args
                self.assertEqual(payload["max_tokens"], 65_536)
                self.assertEqual(payload["thinking"], {"type": "disabled"})
                self.assertEqual(timeout, 600)
                self.assertEqual(llm.max_tokens_for(task), payload["max_tokens"])
                self.assertEqual(llm.cache_key(task)["max_tokens"], payload["max_tokens"])
            llm.complete(_request("extract.parse"))
            self.assertEqual(post.call_args.args[1]["max_tokens"], 32_000)

    def test_template_respects_explicit_request_limits_and_model_reasoning(self):
        llm = DeepSeekLLM(self.cfg, api_key="secret", provider="deepseek", reasoning="high", timeout_sec=45)
        with mock.patch.object(llm, "_post", return_value={"choices": [{"message": {"content": "{}"}}]}) as post:
            llm.complete(LLMRequest(task="template.instantiate", messages=(), max_tokens=1400))
            _, payload, timeout = post.call_args.args
            self.assertEqual(payload["max_tokens"], 1400)
            self.assertEqual(payload["reasoning_effort"], "high")
            self.assertEqual(timeout, 45)
        custom = DeepSeekLLM(self.cfg, api_key="secret", base_url="https://example.test", provider="deepseek")
        self.assertEqual(custom.max_tokens_for("template.instantiate"), 32_000)

    def test_retries_only_retryable_errors(self):
        llm = DeepSeekLLM(self.cfg, api_key="secret", base_url="https://example.test", max_retries=2)
        calls = []
        sleeps = []

        def flaky_post(url, payload, timeout):
            calls.append(1)
            if len(calls) < 3:
                raise LLMRequestError("temporary", details={"retryable": True})
            return {"choices": [{"message": {"content": "{}"}}]}

        llm._post = flaky_post  # type: ignore[method-assign]
        llm.sleep = sleeps.append  # type: ignore[method-assign]
        response = llm.complete(_request())
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [1, 2])
        self.assertEqual(response.text, "{}")

    def test_incomplete_read_is_retryable(self):
        llm = DeepSeekLLM(
            self.cfg, api_key="secret", base_url="https://example.test", max_retries=2
        )
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=http.client.IncompleteRead(b""),
        ):
            with self.assertRaises(LLMRequestError) as ctx:
                llm._post("https://example.test/chat/completions", {}, 10)
        self.assertTrue(ctx.exception.details["retryable"])
        self.assertEqual(ctx.exception.details["error"], "IncompleteRead")

    def test_auth_error_is_not_retried(self):
        llm = DeepSeekLLM(self.cfg, api_key="secret", base_url="https://example.test", max_retries=3)
        calls = []

        def denied(url, payload, timeout):
            calls.append(1)
            raise LLMRequestError("denied", details={"retryable": False})

        llm._post = denied  # type: ignore[method-assign]
        with self.assertRaises(LLMRequestError):
            llm.complete(_request())
        self.assertEqual(len(calls), 1)

    def test_repr_does_not_leak_key(self):
        llm = DeepSeekLLM(self.cfg, api_key="super-secret")
        self.assertNotIn("super-secret", repr(llm))


if __name__ == "__main__":
    unittest.main()


def test_context_error_is_typed_for_text_and_vision():
    import io
    from urllib.error import HTTPError

    from storydb.errors import LLMContextError
    from storydb.llm.glm import GLMLLM
    from storydb.video.vlm import GLMClient, VLMError

    text = DeepSeekLLM(api_key="test", base_url="https://example.test", model="test")
    vision = GLMClient("test", max_retries=0)
    body = b'{"error":{"code":"context_length_exceeded","message":"private provider detail"}}'
    for invoke in (lambda: text.complete(_request()), lambda: vision.chat([])):
        error = HTTPError("https://example.test", 400, "bad request", {}, io.BytesIO(body))
        with mock.patch("urllib.request.urlopen", side_effect=error) as post:
            with unittest.TestCase().assertRaises(LLMContextError) as ctx:
                invoke()
        assert "private provider detail" not in str(ctx.exception.details)
        assert post.call_count == 1

    error = HTTPError("https://example.test", 400, "bad request", {}, io.BytesIO(b'{"error":{"code":"1210"}}'))
    with mock.patch("urllib.request.urlopen", side_effect=error):
        with unittest.TestCase().assertRaises(VLMError) as ctx:
            TaskRunner(
                GLMLLM(vision),
                PromptRegistry(), BuildOptions(),
            ).run("video.shot_evidence", {})
    assert ctx.exception.details["status"] == 400


def test_validation_repair_discards_previous_output_if_context_overflows():
    from storydb.errors import LLMContextError, ValidationError

    task = "extract.parse"
    valid = {"entities": [], "beats": [], "beat_entities": []}
    fake = FakeLLM({task: [valid, LLMContextError("context"), valid]})
    runner = TaskRunner(fake, PromptRegistry(), BuildOptions())
    calls = 0

    def validate(_):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ValidationError("证据不匹配", details={"findings": ["不存在的句号 99"]})

    assert runner.run(task, {"source": "原文"}, validate=validate) == valid
    first, second, third = fake.calls
    assert second.messages[-2]["role"] == "assistant"
    assert "不存在的句号 99" in second.messages[-1]["content"]
    assert third.messages[:2] == first.messages
    assert third.messages[2:] == second.messages[-1:]


def test_context_compaction_retains_main_input_and_validation():
    from storydb.errors import LLMContextError

    task = "extract.parse"
    valid = {"entities": [], "beats": [], "beat_entities": []}
    fake = FakeLLM({task: [LLMContextError("context"), valid]})
    runner = TaskRunner(fake, PromptRegistry(), BuildOptions())
    validate = mock.Mock()
    result = runner.run(task, {"source": "原文", "catalog": [1, 2, 3]}, validate=validate,
                        compact_payload=lambda: {"source": "原文", "catalog": [1]})
    assert result == valid
    assert json.loads(fake.calls[1].messages[-1]["content"]) == {"source": "原文", "catalog": [1]}
    validate.assert_called_once_with(valid)


def test_text_provider_retries_with_reported_output_cap():
    import io
    from urllib.error import HTTPError

    model = DeepSeekLLM(api_key="test", base_url="https://example.test", model="test", max_retries=0)
    payloads = []
    body = b'{"error":{"message":"Invalid max_tokens value, allowed range: [1, 4096]"}}'

    def post(request, **kwargs):
        payloads.append(json.loads(request.data))
        if len(payloads) == 1:
            raise HTTPError(request.full_url, 400, "bad request", {}, io.BytesIO(body))
        return io.BytesIO(b'{"choices":[{"message":{"content":"{}"}}]}')

    with mock.patch("urllib.request.urlopen", side_effect=post):
        assert model.complete(_request()).text == "{}"
    assert [p["max_tokens"] for p in payloads] == [32000, 4096]
    assert payloads[0]["messages"] == payloads[1]["messages"]


def test_json_cutoff_without_finish_reason_uses_output_recovery():
    from storydb.extract.runner import is_length_error

    task = "extract.parse"
    result = {"entities": [], "beats": [], "beat_entities": []}
    malformed = LLMResponse(text='{"entities": [{"name": "部分内容', finish_reason="stop")
    fake = FakeLLM({task: [malformed, result]}, max_tokens=4000)
    runner = TaskRunner(fake, PromptRegistry(), BuildOptions())
    assert runner.run(task, {}) == result
    assert fake.calls[0].max_tokens is None
    assert fake.calls[1].max_tokens == 8000
    assert fake.calls[1].structured_retry
    assert all(message["role"] != "assistant" for message in fake.calls[1].messages)

    runner = TaskRunner(FakeLLM({task: [malformed]}), PromptRegistry(), BuildOptions())
    with unittest.TestCase().assertRaises(LLMOutputError) as ctx:
        runner.run(task, {}, retry_truncated=False)
    assert is_length_error(ctx.exception)


def test_deepseek_structured_retry_disables_reasoning_for_json():
    llm = DeepSeekLLM(api_key="test", base_url="https://api.deepseek.com", model="deepseek-flash",
                      provider="deepseek", reasoning="high")
    with mock.patch.object(llm, "_post", return_value={"choices": [{"message": {"content": "{}"}}]}) as post:
        llm.complete(LLMRequest(task="arrange.scene", messages=(), structured_retry=True))
    assert post.call_args.args[1]["thinking"] == {"type": "disabled"}
    assert "reasoning_effort" not in post.call_args.args[1]


def test_vlm_rate_limit_preserves_retry_after_and_provider_code():
    import io
    from urllib.error import HTTPError

    from storydb.video.vlm import GLMClient, VLMRateLimitError

    error = HTTPError(
        "https://example.test", 429, "rate limit", {"Retry-After": "7"},
        io.BytesIO(b'{"error":{"code":"1305","message":"private provider detail"}}'),
    )
    with mock.patch("urllib.request.urlopen", side_effect=error):
        with unittest.TestCase().assertRaises(VLMRateLimitError) as ctx:
            GLMClient("test", max_retries=3).chat([], retry_rate_limits=False)
    assert ctx.exception.code == "E_VLM_RATE_LIMIT"
    assert ctx.exception.details == {"status": 429, "retryable": True, "provider_code": "1305", "retry_after": 7}
    assert "private provider detail" not in str(ctx.exception)
