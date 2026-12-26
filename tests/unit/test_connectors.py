"""离线验证 IMAP、REST、CalDAV 和声明式能力。"""

import imaplib
import threading
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import respx

from steward.connectors.calendar import CalendarConnector
from steward.connectors.chat import ChatConnector
from steward.connectors.email import EmailConnector, _decode_header
from steward.connectors.github import GitHubConnector
from steward.connectors.local import LocalConnector
from steward.connectors.mcp import MCPConnector
from steward.connectors.registry import ConnectorRegistry
from steward.connectors.screen import ScreenConnector
from steward.core.config import Settings


async def test_imap_thread_timeout_and_cleanup(monkeypatch):
    """即使登录失败仍退出 IMAP，会话和网络操作都带超时。"""
    worker_ids = []
    conn = MagicMock()

    def connect(host, port, ssl_context, timeout):
        assert timeout == 10
        worker_ids.append(threading.get_ident())
        return conn

    monkeypatch.setattr(imaplib, "IMAP4_SSL", connect)
    mail = EmailConnector(imap_host="example.invalid", imap_user="u", imap_password="p")
    conn.login.side_effect = imaplib.IMAP4.error("private")
    assert not (await mail.health()).healthy
    assert await mail.pull(None) == []
    assert conn.logout.call_count == 2
    conn.login.side_effect = None
    conn.search.return_value = ("OK", [b"1 2 3"])
    conn.fetch.side_effect = [
        ("NO", []),
        ("OK", [b"missing"]),
        ("OK", [(b"header", b"From: a@b\r\nSubject: =?unknown-charset?b?SGk=?=\r\n")]),
    ]
    assert (await mail.health()).healthy
    (item,) = await mail.pull(None)
    assert "Hi" in item["summary"] and item["source_ref"] == "email:imap:3"
    conn.sock.settimeout.assert_called_with(10)
    assert threading.get_ident() not in worker_ids and len(worker_ids) == 4
    assert _decode_header(None) == ""
    assert _decode_header("=?UTF-8?b?SGk=?=") == "Hi"


@pytest.mark.parametrize(
    ("connector", "action"),
    [
        (EmailConnector(True), "send_email"),
        (EmailConnector(), "create_draft"),
        (ChatConnector(True), "post_message"),
        (CalendarConnector(), "create_event"),
        (ScreenConnector(), "collect_screen_signal"),
        (LocalConnector(), "write"),
    ],
)
async def test_no_placeholder_success(connector, action):
    """没有实现的动作与未知动作均不得伪造成功。"""
    assert not (await connector.execute({"action_type": action})).success
    assert not (await connector.execute({"action_type": "unknown"})).success
    assert await connector.pull(None) == []
    assert await connector.required_scopes()
    if connector.name != "local":
        assert action in await connector.capabilities()


@respx.mock
async def test_github_pull_and_write():
    """过滤通知、Issue、PR 混合列表，校验读写请求语义。"""
    gh = GitHubConnector("fake", "a/b")
    base = "https://api.github.com"
    n = respx.get(base + "/notifications").respond(
        json=[None, {"id": "1", "subject": {"title": "notice"}}, {"repository": None}]
    )
    respx.get(base + "/repos/a/b/issues").respond(
        json=[{"pull_request": {"id": 1}}, {"number": 5, "labels": [{"name": "bug"}], "user": None}]
    )
    respx.get(base + "/repos/a/b/pulls").respond(
        json=[{"number": 6, "draft": True, "user": {"login": "demo"}}]
    )
    events = await gh.pull("cursor")
    assert n.calls.last.request.url.params["since"] == "cursor"
    assert [item["source_ref"] for item in events] == [
        "github:notif:1",
        "github:issue:a/b#5",
        "github:pr:a/b#6",
    ]
    assert events[1]["entities"][-1] == "bug" and events[2]["actor"] == "demo"
    respx.get(base + "/rate_limit").respond(200)
    assert (await gh.health()).healthy
    url = base + "/repos/a/b/issues/5"
    for action, route in [
        ("add_issue_comment", respx.post(url + "/comments")),
        ("set_issue_state", respx.patch(url)),
    ]:
        payload = {"owner": "a", "repo": "b", "issue_number": 5, "body": "hi", "state": "closed"}
        route.mock(
            side_effect=[
                httpx.Response(201),
                httpx.Response(403, text="private"),
                httpx.ReadTimeout("no"),
            ]
        )
        assert (await gh.execute({"action_type": action, "payload": payload})).success
        for _ in range(2):
            result = await gh.execute({"action_type": action, "payload": payload})
            assert not result.success and "private" not in str(result)
        payload["issue_number"] = "bad"
        assert not (await gh.execute({"action_type": action, "payload": payload})).success


@respx.mock
async def test_bad_responses_and_timeouts():
    """上游 HTML、超时和状态码错误不能击穿健康检查。"""
    gh = GitHubConnector("dummy", "team/repo")
    route = respx.get(url__startswith="https://api.github.com/")
    for mock in [
        httpx.Response(502, text="private"),
        httpx.ReadTimeout("down"),
        httpx.Response(200, text="<html>"),
    ]:
        route.mock(
            side_effect=mock if isinstance(mock, Exception) else None,
            return_value=mock if isinstance(mock, httpx.Response) else None,
        )
        assert await gh.pull(None) == []
        if not isinstance(mock, httpx.Response) or mock.status_code != 200:
            health = await gh.health()
            assert not health.healthy and "private" not in health.message


@respx.mock
async def test_calendar(monkeypatch):
    """验证时段请求、日程标准化和健康检查。"""
    url = "https://calendar.invalid/schedule"
    cal = CalendarConnector(url + "/", "user", "password")
    route = respx.route(method="REPORT", url=url).respond(
        207, text="BEGIN:VEVENT\nUID:123\nSUMMARY:Meeting\nDTSTART:now\nEND:VEVENT"
    )
    (item,) = await cal.pull(None)
    assert item["source_ref"] == "caldav:123" and "Meeting" in item["summary"]
    assert b"time-range" in route.calls.last.request.content
    respx.options(url).mock(
        side_effect=[
            httpx.Response(200),
            httpx.Response(401, text="private"),
            httpx.ReadTimeout("error"),
        ]
    )
    assert (await cal.health()).healthy
    for _ in range(2):
        health = await cal.health()
        assert not health.healthy and "private" not in health.message
    logger = MagicMock()
    monkeypatch.setattr("steward.connectors.calendar.logger", logger)
    route.mock(side_effect=httpx.ReadTimeout("private connection details"))
    assert await cal.pull(None) == []
    logger.warning.assert_called_once_with("caldav_pull_failed", error="ReadTimeout")


@respx.mock
async def test_mcp_responses():
    """仅接受网关明确成功，拒绝非对象或截断响应。"""
    url = "https://mcp.invalid"
    mcp = MCPConnector(url + "/", "key")
    for endpoint, route in [
        ("events", respx.get(url + "/events")),
        ("execute", respx.post(url + "/execute")),
        ("health", respx.get(url + "/health")),
    ]:
        route.mock(
            side_effect=[
                httpx.Response(200, json={"success": True, "events": [{}, 1]}),
                httpx.Response(500),
                httpx.ConnectError("offline"),
                httpx.Response(200, json=[]),
                httpx.Response(200, text="bad"),
            ]
        )
        if endpoint == "events":
            assert await mcp.pull("abc") == [{}]
            for _ in range(4):
                assert await mcp.pull(None) == []
        elif endpoint == "execute":
            assert (await mcp.execute({})).success
            for _ in range(4):
                assert not (await mcp.execute({})).success
        else:
            assert (await mcp.health()).healthy
            assert not (await mcp.health()).healthy
            assert not (await mcp.health()).healthy


async def test_registry_specs_and_isolation(tmp_path, monkeypatch, caplog):
    """自定义规格目录、字段空白和异常连接器隔离。"""
    (tmp_path / "bad.yaml").write_text("[")
    (tmp_path / "demo.yaml").write_text(
        "connector: demo\nimplemented: true\nactions:\n  - name: send\n    required_payload_fields: [message]"
    )
    registry = ConnectorRegistry(Settings(connector_specs_dir=str(tmp_path)))
    assert "bad.yaml" in caplog.text
    assert registry._runtime.names() == ["demo"]
    assert not registry.validate_action(
        connector="demo", action_type="send", payload={"message": "  "}
    )[0]
    assert registry.validate_action(
        connector="demo", action_type="send", payload={"message": "hello"}
    )[0]
    monkeypatch.setattr(
        registry.get("github"), "health", AsyncMock(side_effect=RuntimeError("private"))
    )
    health = await registry.health()
    assert not health["github"].healthy and "private" not in str(health)
    assert health["manual"].healthy and sorted(health) == registry.names()
    with pytest.raises(KeyError):
        registry.get("unknown")
