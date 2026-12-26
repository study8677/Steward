"""OpenAI 兼容网关的离线重试、降级与输出校验。"""

import json
from unittest.mock import AsyncMock

import httpx
import pytest
import respx

from steward.core.config import Settings
from steward.services.model_gateway import ModelGateway, SpaceCandidate

URL = "https://model.invalid/v1/chat/completions"


def _gateway():
    return ModelGateway(
        Settings(
            model_base_url="https://model.invalid/v1/",
            model_api_key="fake",
            model_max_retries=1,
            model_default="first",
            model_fallback="backup",
            github_token="fake",
        )
    )


def _completion(text):
    return httpx.Response(200, json={"choices": [{"message": {"content": text}}]})


@respx.mock
async def test_transient_retry_then_fallback(monkeypatch):
    """临时错误在原模型有限重试，再用后备模型，路径只有一个斜杠。"""
    gateway = _gateway()
    sleep = AsyncMock()
    monkeypatch.setattr("steward.services.model_gateway.asyncio.sleep", sleep)
    route = respx.post(URL).mock(
        side_effect=[
            httpx.Response(429),
            httpx.Response(502),
            httpx.ReadTimeout("timeout"),
            _completion(
                'prefix {bad} {"summary":"ok","source":"unknown","confidence":"bad","entities":["","a"]} {"other":1}'
            ),
        ]
    )
    data = await gateway.parse_natural_language_event_text("item")
    assert data["summary"] == "ok" and data["source"] == "manual"
    assert data["confidence"] == 0.85 and data["entities"] == ["a"]
    assert [json.loads(call.request.content)["model"] for call in route.calls] == [
        "first",
        "first",
        "backup",
        "backup",
    ]
    assert sleep.await_count == 2


@respx.mock
@pytest.mark.parametrize(
    "raw",
    [b"<html>", b"[]", b'{"choices":[null]}', b'{"choices":[{"message":null}]}', b'{"choices":[]}'],
)
async def test_malformed_response_falls_back(raw):
    """网关错误页和畸形消息不会阻断路由或简报。"""
    gateway = _gateway()
    respx.post(URL).respond(content=raw)
    candidate = SpaceCandidate("SPACE_X", "focus", ["repo"])
    decision = await gateway.route_space("other", [], [candidate])
    assert decision.target == "NEW"
    kwargs = {
        "plan_id": "p",
        "intent": "review",
        "risk_level": "high",
        "priority": "P0",
        "reversibility": "irreversible",
        "steps": [],
    }
    fallback = await ModelGateway(Settings()).summarize_pending_plan(**kwargs)
    assert await gateway.summarize_pending_plan(**kwargs) == fallback
    assert (await gateway.parse_natural_language_event_text("原文"))["summary"] == "原文"


@respx.mock
async def test_github_actor_and_reply(tmp_path):
    """身份请求失败不做永久缓存，评论和仓库信息传入回复提示。"""
    gateway = _gateway()
    user = respx.get("https://api.github.com/user").mock(
        side_effect=[
            httpx.Response(502),
            httpx.Response(200, text="bad"),
            httpx.ConnectError("down"),
            httpx.Response(200, json={"login": "Bot"}),
        ]
    )
    for _ in range(3):
        assert not await gateway.is_github_actor_self("bot")
    assert await gateway.is_github_actor_self("bot")
    assert not await gateway.is_github_actor_self("other")
    assert user.call_count == 4
    url = "https://api.github.com/repos/a/b/issues/9"
    respx.get(url).respond(json={"title": "Issue title", "body": "details"})
    respx.get(url + "/comments").respond(
        json=[None, {}, {"user": {"login": "alice"}, "body": "context marker"}]
    )
    route = respx.post(URL).mock(
        side_effect=[_completion("short"), _completion("分析已完成" * 300)]
    )
    (tmp_path / "README.md").write_text("GitHub   webhook")
    (tmp_path / "README_CN.md").write_text("second")
    repo = gateway.build_local_repo_context(workspace_dir=tmp_path, file_limit=1)
    assert "GitHub webhook" in repo and "second" not in repo
    kwargs = {
        "owner": "a",
        "repo": "b",
        "issue_number": 9,
        "event_summary": "update",
        "intent": "reply",
        "repo_context": repo,
    }
    reply = await gateway.compose_github_issue_reply(**kwargs)
    assert "Issue title" in reply
    assert "context marker" in route.calls.last.request.content.decode()
    assert len(await gateway.compose_github_issue_reply(**kwargs)) == 1200


@respx.mock
async def test_invalid_model_fields(monkeypatch):
    """模型返回部分非法步骤时必须回到候选计划并要求确认。"""
    gateway = _gateway()
    route = respx.post(URL).mock(
        side_effect=[
            _completion('{"updates":1,"custom_providers":false}'),
            _completion(
                '{"risk_level":"???","priority":"P9","reversibility":"unknown","steps":[{"connector":"manual","action_type":"record_note"},null]}'
            ),
        ]
    )
    config = await gateway.parse_integration_config_text("test")
    assert config["updates"] == {} and config["custom_providers"] == []
    result = await gateway.plan_event_execution(
        event_summary="review",
        source="manual",
        source_ref="ref",
        entities=[],
        default_intent="review",
        default_risk_level="medium",
        default_priority="P2",
        default_reversibility="reversible",
        default_requires_confirmation=False,
        candidate_steps=[{"connector": "agent", "action_type": "agent_execute"}],
    )
    assert route.call_count == 2 and result["requires_confirmation"]
    assert result["risk_level"] == "medium" and result["steps"][0]["connector"] == "agent"


def test_router_confidence_and_regex():
    """非法置信度不能升级为确信，回退目标必须来自候选。"""
    gateway = _gateway()
    candidates = [SpaceCandidate("SPACE_X", "", [])]
    for raw in ("NaN", "abc", "inf"):
        decision = gateway._parse_router_response(
            json.dumps({"target": "SPACE_X", "confidence": raw}), candidates
        )
        assert decision and decision.confidence == 0
    assert gateway._parse_router_response("SPACE_FAKE confidence=1", candidates) is None
    decision = gateway._parse_router_response("SPACE_X confidence=0.9", candidates)
    assert decision and decision.confidence == 0.9
