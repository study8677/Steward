"""编译、日志、简报和执行中心的边界条件。"""

from time import thread_time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from steward.core.logging import _redact
from steward.planning.plan_compiler import PlanCompiler
from steward.services.briefing import BriefingService
from steward.services.dashboard import DashboardService, _cache_summary, _log_time


def _compile(steps):
    return PlanCompiler().compile(
        intent="reply",
        source="github",
        source_ref="owner/repo#42",
        risk_level="low",
        reversibility="reversible",
        requires_confirmation=False,
        raw_steps=steps,
    )


@pytest.mark.parametrize(
    "bad",
    [
        None,
        {},
        {"connector": "github"},
        {"connector": None, "action_type": "comment"},
        {"connector": "a", "action_type": "b", "payload": []},
        {
            "connector": "github",
            "action_type": "add_issue_comment",
            "payload": {"issue_number": "bad"},
        },
        {"connector": "a", "action_type": "x" * 150},
    ],
)
def test_partial_compilation_fails(bad):
    """部分步骤异常时不允许仅执行剩余步骤。"""
    step = {"connector": "github", "action_type": "add_issue_comment", "payload": {"body": "ok"}}
    plan, error = _compile([step, bad])
    assert plan is None and error and error.details
    plan, error = _compile([step])
    assert plan and plan.steps[0].payload["issue_number"] == 42


def test_log_sanitization_and_ordering():
    """脱敏嵌套密钥及 Bearer，按实际 UTC 时刻排序。"""
    data = {
        "token": "private",
        "nested": [{"api_key": "private", "header": "Bearer private"}],
        "count": 5,
    }
    result = _redact(data)
    assert "private" not in str(result) and result["count"] == 5
    assert _log_time({"timestamp": "2026-01-01T03:00:00+08:00"}) < _log_time(
        {"timestamp": "2026-01-01T00:00:00"}
    )
    cache = {}
    for i in range(510):
        _cache_summary(cache, str(i), "summary")
    assert len(cache) == 500 and "0" not in cache and "509" in cache


def test_log_token_metrics_and_credentials():
    """保留用量统计，隐藏结构化和文本中的凭据。"""
    usage = {"total_tokens": 15, "prompt_tokens": 10, "completion_tokens": 5, "token_count": 15}
    data = {
        "usage": usage,
        "access_tokens": ["private"],
        "total_tokens": "private",
        "url": "https://example.test/?api_key=private&access_token=private==&page=2",
        "message": 'total_tokens=15 password="private value" client_secret=private; API-Key = private',
        "auth": "authorization=Bearer private, status=200",
    }
    result = _redact(data)
    assert result["usage"] == usage
    assert "private" not in str(result)
    assert (
        result["url"] == "https://example.test/?api_key=[REDACTED]&access_token=[REDACTED]&page=2"
    )
    assert (
        result["message"]
        == "total_tokens=15 password=[REDACTED] client_secret=[REDACTED]; API-Key = [REDACTED]"
    )
    assert "status=200" in result["auth"]


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("Authorization: Basic dXNlcjpwYXNz", "Authorization: [REDACTED]"),
        ("Authorization: Basic OpenAI", "Authorization: [REDACTED]"),
        ("auth failed: Basic dXNlcjpwYXNz", "auth failed: Basic [REDACTED]"),
        ('{"msg":"Basic 55So5oi3OuWvhueggQ=="}', '{"msg":"Basic [REDACTED]"}'),
        ("Basic OnBhc3M=, Basic dXNlcjo", "Basic [REDACTED], Basic [REDACTED]"),
        ('{"msg": "sent Bearer sk-12345"}', '{"msg": "sent Bearer [REDACTED]"}'),
        ("('Bearer a.b-c_d==')", "('Bearer [REDACTED]')"),
        ("[Bearer abc]", "[Bearer [REDACTED]]"),
        ("Bearer [REDACTED]", "Bearer [REDACTED]"),
        ("api_key: private, status: 200", "api_key: [REDACTED], status: 200"),
        ("X-Steward-Webhook-Token: private", "X-Steward-Webhook-Token: [REDACTED]"),
        (
            r'body={"api_key": "private \"value\"", "total_tokens": 15}',
            'body={"api_key": "[REDACTED]", "total_tokens": 15}',
        ),
        (
            "postgresql+asyncpg://steward:private@127.0.0.1:5432/steward",
            "postgresql+asyncpg://[REDACTED]@127.0.0.1:5432/steward",
        ),
        (
            "failed https://alice:p%40ss@cal.example.com/dav?api_key=private&page=2",
            "failed https://[REDACTED]@cal.example.com/dav?api_key=[REDACTED]&page=2",
        ),
        ("redis://:secret@host/0", "redis://[REDACTED]@host/0"),
        ("https://user:p@ss@host/path", "https://[REDACTED]@host/path"),
        ("https://u1:p1@h1,admin@h2", "https://[REDACTED]@h1,admin@h2"),
    ],
)
def test_log_embedded_credentials(message, expected):
    """隐藏请求头、内嵌 JSON 和 URL 凭据，保留上下文。"""
    assert _redact(message) == expected


def test_log_plain_text():
    """时间、状态、普通 URL 和数字用量应保持可读。"""
    message = "12:30 status: 200 Basic plan https://example.test:443/users/a@b?q=1 total_tokens: 15"
    assert _redact(message) == message
    assert _redact("Basic guide https://token:443/docs") == "Basic guide https://token:443/docs"
    payload = '{"url":"https://example.test:443","email":"a@b.org"}'
    assert _redact(payload) == payload
    payload = "{'url':'https://example.test:443','email':'a@b.org'}"
    assert _redact(payload) == payload


@pytest.mark.parametrize("separator", list("""'",;<>()[]{}"""))
def test_log_url_stops_at_separator(separator):
    """带端口的 URL 不应与相邻邮箱拼成凭据。"""
    message = f"url=https://example.test:443{separator}email=a@b.org"
    assert _redact(message) == message


@pytest.mark.parametrize(
    "message",
    [
        "Using Basic OpenAI client",
        "Basic Operations guide",
        "Basic Options menu",
        "Basic Overview of Steward",
        "Basic Output format",
        "Basic On-premise setup",
        "Basic dXNlcjpwYXNz-suffix",
        "Basic dTpwAQ==",  # 解码后包含控制字符
    ],
)
def test_log_basic_plain_text(message):
    """普通英文和不完整或不可打印的 Basic 候选值保持原样。"""
    assert _redact(message) == message


@pytest.mark.parametrize("separator", ["-", ".", "+"])
def test_log_long_scheme_like_text(separator):
    """长文本不应在每个协议名内部的分隔符后重复扫描余下字符。"""
    message = f"a{separator}" * 20_000
    start = thread_time()
    result = _redact(message)
    elapsed = thread_time() - start
    assert result == message
    # 仅计当前线程的 CPU 时间，给正常的毫秒级扫描留足余量。
    assert elapsed < 1.0


@pytest.mark.parametrize("language", ["zh", "en"])
def test_dashboard_execution_labels(language):
    """双语状态说明应保留进度、错误和有效记录地址。"""
    dash = DashboardService.__new__(DashboardService)
    assert dash._record_url("manual:record_note:bad.txt") is None
    assert dash._record_url("manual:record_note:sub/a.md") == "/api/v1/dashboard/records/a.md"
    assert dash._payload_summary({"title": " ", "subject": "x" * 100}) == "x" * 80
    assert "subject" in dash._step_label("manual", "record_note", "subject", lang=language)
    assert "1" in dash._human_last_error("step_0_invalid", lang=language)
    for error in [
        "step_0_failed:reason",
        "step_0_exception:reason",
        "reflection_halt:reason",
        "reflection_replan_invalid:reason",
    ]:
        assert "reason" in dash._human_last_error(error, lang=language)
    assert "disabled" in dash._human_last_error("execution_engine_disabled", lang="en")
    assert "Timeout" in dash._human_error("Timeout", None, lang=language)
    assert dash._human_error("connector_error", None, lang=language)
    for detail, expected in [
        ("exception:Network", "Network"),
        ("manual:note", "note"),
        ("manual:record_note:a.md", "a.md"),
        ("", "example"),
    ]:
        assert expected in dash._human_attempt_detail(
            detail=detail,
            connector="manual",
            action_type="record_note",
            payload_summary="example",
            lang=language,
        )

    def summary(status):
        return dash._execution_summary(
            status=status,
            total_steps=3,
            succeeded_steps=1,
            current_step=2,
            trigger_reason="test",
            last_error="",
            lang=language,
        )

    assert "3" in summary("running")
    assert "test" in summary("queued")
    assert len({summary(s) for s in ("retrying", "waiting", "failed", "queued", "running")}) == 5


async def test_brief_deduplicates_without_sleep(monkeypatch):
    """同一计划多条日志只汇总一次，限制条数并消除无条件节流。"""
    sleep = AsyncMock()
    monkeypatch.setattr("asyncio.sleep", sleep)
    model = SimpleNamespace(
        summarize_executed_plan=AsyncMock(return_value="review"), is_model_configured=lambda: True
    )
    brief = BriefingService(model)

    def row(pid):
        return SimpleNamespace(
            DecisionLog=SimpleNamespace(plan_id=pid, reason="test", outcome=""),
            ActionPlan=None,
            TaskCandidate=None,
        )

    result = await brief._summarize_rows(
        [row("a"), row("a"), row("b")], default_outcome="pending", max_items=1, content_level="rich"
    )
    assert result == ["review"]
    model.summarize_executed_plan.assert_awaited_once()
    sleep.assert_not_awaited()
