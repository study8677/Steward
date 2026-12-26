"""官方握手、凭据与反压失败回滚。"""

import hashlib
import hmac
import shutil
import subprocess
import time

import pytest
from fastapi import HTTPException

from steward.connectors.provider_adapters import GoogleCalendarWebhookAdapter, SlackWebhookAdapter
from steward.core.config import get_settings
from steward.services.webhook_backpressure import WebhookBackpressureService


def _signed(provider, raw):
    if provider == "github":
        sig = hmac.new(b"github-test-secret", raw, hashlib.sha256).hexdigest()
        return {
            "x-github-event": "ping",
            "x-github-delivery": "1",
            "x-hub-signature-256": f"sha256={sig}",
        }
    ts = str(int(time.time()))
    sig = hmac.new(b"slack-test-secret", f"v0:{ts}:".encode() + raw, hashlib.sha256).hexdigest()
    return {"x-slack-signature": f"v0={sig}", "x-slack-request-timestamp": ts}


def test_handshake_and_bad_payloads(client):
    """先按原始字节验签，再拒绝畸形请求。"""
    for provider, body, expected in [
        ("slack", b'{"type":"url_verification","challenge":"xyz"}', {"challenge": "xyz"}),
        ("github", b"{}", {"status": "ok"}),
    ]:
        url = f"/api/v1/webhooks/providers/{provider}"
        assert client.post(url, content=body, headers=_signed(provider, body)).json() == expected
        assert (
            client.post(url, content=body, headers=_signed(provider, b"wrong")).status_code == 401
        )
        for raw in [b"\xff", b"{", b"[]"]:
            assert client.post(url, content=raw, headers=_signed(provider, raw)).status_code == 400
    raw = b'{"issue":{"number":"bad"}}'
    headers = {**_signed("github", raw), "x-github-event": "issues"}
    assert (
        client.post("/api/v1/webhooks/providers/github", content=raw, headers=headers).status_code
        == 400
    )
    assert (
        not SlackWebhookAdapter(get_settings())
        .verify(b"", {"x-slack-request-timestamp": "1", "x-slack-signature": "v0=bad"})
        .ok
    )


def test_missing_provider_tokens_and_topic(client):
    """已配置主题和频道均不可省略，空令牌默认拒绝。"""
    cfg = get_settings()
    base = "/api/v1/webhooks/providers/"
    cfg.gmail_pubsub_topic = "match"
    gmail = {"authorization": "Bearer gmail-token"}
    assert client.post(base + "gmail", json={}, headers=gmail).status_code == 401
    gmail["x-goog-topic"] = "match"
    assert client.post(base + "gmail", json={}, headers=gmail).status_code == 200
    cal = {"x-goog-channel-token": "calendar-token"}
    assert GoogleCalendarWebhookAdapter(cfg).verify(cal).dedup_key is None
    for provider, headers in [("gmail", gmail), ("google-calendar", cal)]:
        for raw in (b"[]", b"{", b"\xff"):
            assert client.post(base + provider, headers=headers, content=raw).status_code == 400
    cfg.google_calendar_channel_ids = "expected"
    assert client.post(base + "google-calendar", headers=cal).status_code == 401
    cfg.google_calendar_channel_ids = ""
    cfg.gmail_pubsub_verification_token = cfg.google_calendar_channel_token = ""
    for provider in ("gmail", "google-calendar", "slack", "github"):
        assert client.post(base + provider, json={}).status_code == 401


def test_generic_auth_and_dedup(client):
    """共享密钥只补缺省值，开发开关不覆盖已配置的密钥。"""
    cfg = get_settings()
    url = "/api/v1/events/webhook"
    assert client.post(url, json={}).status_code == 401
    cfg.allow_insecure_dev_webhooks = True
    assert client.post(url, json={}).status_code == 200
    cfg.env = "prod"
    assert client.post(url, json={}).status_code == 401
    cfg.webhook_shared_secret = "shared"
    headers = {"x-steward-webhook-token": "shared"}
    assert client.post("/api/v1/webhooks/email", headers=headers, json={}).status_code == 401
    for endpoint in [
        url,
        "/api/v1/webhooks/chat",
        "/api/v1/webhooks/calendar",
        "/api/v1/webhooks/screen",
        "/api/v1/webhooks/mcp/test",
    ]:
        assert client.post(endpoint, json={}).status_code == 401
        assert client.post(endpoint, headers=headers, json={"event_id": "one"}).status_code == 200
        assert client.post(endpoint, headers=headers, json={"event_id": "one"}).status_code == 202
    for bad in ("abc", "NaN", "Inf", {}, True, None):
        assert client.post(url, headers=headers, json={"confidence": bad}).status_code == 400


def test_webhook_config_whitespace(client):
    """空白渠道密钥回退共享密钥，开发豁免不能绕过已配置的密钥。"""
    cfg = get_settings()
    cfg.env = "dev"
    cfg.allow_insecure_dev_webhooks = True
    cfg.email_webhook_secret = " \t "
    cfg.webhook_shared_secret = " shared \n"
    url = "/api/v1/webhooks/email"
    shared = {"x-steward-webhook-token": "shared"}
    assert client.post(url, json={}).status_code == 401
    assert client.post(url, headers=shared, json={}).status_code == 200
    cfg.email_webhook_secret = "\t channel "
    assert client.post(url, headers=shared, json={}).status_code == 401
    channel = {"x-steward-webhook-token": "channel"}
    assert client.post(url, headers=channel, json={}).status_code == 200


def test_provider_config_whitespace(client):
    """去除配置值首尾空白，保留 Gmail 主题和令牌校验。"""
    cfg = get_settings()
    cfg.gmail_pubsub_verification_token = " gmail-token\t"
    cfg.gmail_pubsub_topic = " match "
    url = "/api/v1/webhooks/providers/gmail"
    headers = {"authorization": "Bearer gmail-token"}
    assert client.post(url, json={}, headers=headers).status_code == 401
    headers["x-goog-topic"] = "match"
    assert client.post(url, json={}, headers=headers).status_code == 200
    cfg.gmail_pubsub_topic = " \t"
    assert (
        client.post(url, json={}, headers={"authorization": "Bearer gmail-token"}).status_code
        == 200
    )
    cfg.google_calendar_channel_token = " calendar-token "
    calendar = GoogleCalendarWebhookAdapter(cfg)
    assert calendar.verify({"x-goog-channel-token": "calendar-token"}).ok
    assert not calendar.verify({"x-goog-channel-token": "wrong"}).ok


def test_ingest_retry(client, monkeypatch):
    """入库失败后相同 delivery 能再次处理。"""
    service = client.app.state.services.event_ingest_service
    original = service.ingest_manual_event

    async def fail(*args):
        raise HTTPException(503)

    url = "/api/v1/webhooks/email"
    headers = {"x-steward-webhook-token": "email-secret"}
    payload = {"event_id": "retry"}
    monkeypatch.setattr(service, "ingest_manual_event", fail)
    assert client.post(url, headers=headers, json=payload).status_code == 503
    monkeypatch.setattr(service, "ingest_manual_event", original)
    assert client.post(url, headers=headers, json=payload).status_code == 200


async def test_dedup_cap():
    """去重表容量有限，已过期渠道窗口同步清除。"""
    svc = WebhookBackpressureService(max_dedup_entries=1, window_seconds=-1)
    for provider in ["a", "b", "a"]:
        assert (await svc.admit(provider, "key")).accepted
        assert (await svc.admit(provider, "key")).reason == "in_progress"
        await svc.release(provider, "key")
        assert (await svc.admit(provider, "key")).reason == "duplicate_event"
    assert not svc._recent_events and not svc._inflight and not svc._pending
    assert len(svc._dedup_cache) == 1


@pytest.fixture()
def renderer(client):
    """取出实际提供给浏览器的渲染函数，避免启动仪表盘轮询。"""
    js = client.get("/ui/dashboard.js").text
    return js[js.index("function renderBriefMarkdown(") :].split("async function")[0]


def test_safe_brief_renderer(client, renderer):
    """简报仅创建固定节点和文本，移除外部脚本和原始 HTML 入口。"""
    assert "marked" not in client.get("/dashboard").text
    assert "textContent" in renderer and "replaceChildren" in renderer
    assert "innerHTML" not in renderer and ".href" not in renderer and ".src" not in renderer


def test_brief_dom_rendering(renderer):
    """实际执行渲染器，空行分隔列表，链接和 HTML 保持原文。"""
    node = shutil.which("node")
    if not node:
        pytest.skip("需要 Node.js 执行简报渲染器")
    script = r"""
const assert = require("node:assert/strict");
function append(child) { this.children.push(child); }
function container(tag) { return {tag, children: [], append}; }
const document = {
  createDocumentFragment: () => container("fragment"),
  createElement: tag => tag === "ul" ? container(tag) : {tag},
};
const briefMarkdownEl = {replaceChildren(fragment) { this.children = fragment.children; }};
const js = "[click](javascript:alert(1))";
const data = "[open](data:text/html,<script>alert(1)</script>)";
const html = "<img src=x onerror=alert(1)>";
renderBriefMarkdown([
  "", "# Brief", "", "1) 已自动完成", "- " + js, " \t", "* " + data, html, "",
].join("\r\n"));
assert.deepEqual(briefMarkdownEl.children, [
  {tag: "h3", textContent: "Brief"},
  {tag: "h3", textContent: "1) 已自动完成"},
  {tag: "ul", append, children: [{tag: "li", textContent: js}]},
  {tag: "ul", append, children: [{tag: "li", textContent: data}]},
  {tag: "p", textContent: html},
]);
"""
    subprocess.run([node, "-"], input=renderer + script, text=True, check=True, timeout=10)


def test_concurrent_delivery_and_throttling(client):
    """同一投递处理中未确认成功，应要求稍后重试。"""
    svc = client.app.state.webhook_backpressure
    assert client.portal.call(svc.admit, "channel:email", "active").accepted
    headers = {"x-steward-webhook-token": "email-secret"}
    result = client.post("/api/v1/webhooks/email", json={"event_id": "active"}, headers=headers)
    assert result.status_code == 429
    client.portal.call(svc.release, "channel:email", "active")
    assert (
        client.post(
            "/api/v1/webhooks/email", json={"event_id": "active"}, headers=headers
        ).status_code
        == 202
    )
