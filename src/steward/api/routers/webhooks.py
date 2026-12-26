"""Webhook 接入路由，覆盖通用渠道与真实 Provider 适配器。"""

from __future__ import annotations

import json
from typing import Any, cast

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from steward.api.deps import get_services, get_session
from steward.connectors.normalizers import normalize_webhook_payload
from steward.connectors.provider_adapters import (
    GitHubWebhookAdapter,
    GmailWebhookAdapter,
    GoogleCalendarWebhookAdapter,
    SlackWebhookAdapter,
    valid_token,
)
from steward.domain.schemas import EventIngestRequest, EventIngestResponse
from steward.services.container import ServiceContainer
from steward.services.webhook_backpressure import WebhookBackpressureService

router = APIRouter(prefix="/api/v1/webhooks", tags=["webhooks"])


def _parse_object(raw: bytes) -> dict[str, Any]:
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError) as exc:
        raise HTTPException(400, "invalid_json") from exc
    if not isinstance(payload, dict):
        raise HTTPException(400, "invalid_payload")
    return payload


def _normalize_channel(channel: str, payload: dict[str, Any]) -> EventIngestRequest:
    try:
        return normalize_webhook_payload(channel, payload)
    except (ValueError, OverflowError) as exc:
        raise HTTPException(400, "invalid_payload") from exc


async def ingest_channel(
    request: Request,
    session: AsyncSession,
    services: ServiceContainer,
    channel: str,
    payload: dict[str, Any],
    token: str | None,
) -> EventIngestResponse:
    """验证并限制共享密钥渠道的事件接入。"""
    _assert_webhook_secret(services, channel, token)
    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider=f"channel:{channel}",
        event_request=_normalize_channel("chat" if channel == "mcp" else channel, payload),
        dedup_key=str(payload.get("event_id") or payload.get("message_id") or "") or None,
    )


def _assert_webhook_secret(
    services: ServiceContainer,
    channel: str,
    webhook_token: str | None,
) -> None:
    """校验渠道 webhook 密钥。"""
    per_channel_secret = {
        "email": services.settings.email_webhook_secret,
        "chat": services.settings.chat_webhook_secret,
        "calendar": services.settings.calendar_webhook_secret,
        "screen": services.settings.screen_webhook_secret,
        "mcp": services.settings.webhook_shared_secret,
    }.get(channel, "")
    expected = per_channel_secret.strip() or services.settings.webhook_shared_secret
    if not valid_token(services.settings, expected, webhook_token):
        raise HTTPException(status_code=401, detail=f"invalid_{channel}_webhook_secret")


def _headers_to_lower_dict(request: Request) -> dict[str, str]:
    """将请求头转成小写键。"""
    return {key.lower(): value for key, value in request.headers.items()}


def _get_backpressure(request: Request) -> WebhookBackpressureService:
    """读取应用级反压服务。"""
    return cast(WebhookBackpressureService, request.app.state.webhook_backpressure)


async def _ingest_with_backpressure(
    *,
    request: Request,
    session: AsyncSession,
    services: ServiceContainer,
    provider: str,
    event_request: EventIngestRequest,
    dedup_key: str | None,
) -> EventIngestResponse:
    """统一反压控制并执行事件入链。"""
    backpressure = _get_backpressure(request)
    admission = await backpressure.admit(provider, dedup_key)
    if admission.reason == "in_progress":
        raise HTTPException(429, "delivery_in_progress")
    if admission.duplicate:
        raise HTTPException(status_code=202, detail="duplicate_event")
    if not admission.accepted:
        raise HTTPException(status_code=429, detail=f"webhook_backpressure:{admission.reason}")

    succeeded = False
    try:
        result = await services.event_ingest_service.ingest_manual_event(session, event_request)
        succeeded = True
        return result
    finally:
        await backpressure.release(provider, dedup_key, succeeded=succeeded)


@router.post("/email", response_model=EventIngestResponse)
async def email_webhook(
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收邮件 webhook。"""
    return await ingest_channel(request, session, services, "email", payload, webhook_token)


@router.post("/chat", response_model=EventIngestResponse)
async def chat_webhook(
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收聊天 webhook。"""
    return await ingest_channel(request, session, services, "chat", payload, webhook_token)


@router.post("/calendar", response_model=EventIngestResponse)
async def calendar_webhook(
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收日历 webhook。"""
    return await ingest_channel(request, session, services, "calendar", payload, webhook_token)


@router.post("/screen", response_model=EventIngestResponse)
async def screen_webhook(
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收屏幕传感器 webhook。"""
    return await ingest_channel(request, session, services, "screen", payload, webhook_token)


@router.post("/mcp/{server}", response_model=EventIngestResponse)
async def mcp_webhook(
    server: str,
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收 MCP 桥接 webhook。"""
    decorated_payload = dict(payload)
    entities = decorated_payload.get("entities", [])
    if isinstance(entities, list):
        entities.append(f"mcp:{server}")
        decorated_payload["entities"] = entities
    decorated_payload["source_ref"] = str(decorated_payload.get("source_ref", f"mcp:{server}"))
    decorated_payload["actor"] = str(decorated_payload.get("actor", f"mcp:{server}"))
    return await ingest_channel(request, session, services, "mcp", decorated_payload, webhook_token)


@router.post("/providers/slack", response_model=EventIngestResponse | dict[str, str])
async def slack_provider_webhook(
    request: Request,
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse | dict[str, str]:
    """接收并验证 Slack 官方事件回调。"""
    raw_body = await request.body()
    headers = _headers_to_lower_dict(request)

    adapter = SlackWebhookAdapter(services.settings)
    verified = adapter.verify(raw_body, headers)
    if not verified.ok:
        raise HTTPException(status_code=401, detail=verified.reason)

    payload = _parse_object(raw_body)

    if payload.get("type") == "url_verification":
        challenge = str(payload.get("challenge", ""))
        if not challenge:
            raise HTTPException(status_code=400, detail="missing_challenge")
        return {"challenge": challenge}

    event_request = adapter.normalize(payload)
    dedup_key = str(payload.get("event_id", "")) or None
    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider="slack",
        event_request=event_request,
        dedup_key=dedup_key,
    )


@router.post("/providers/github", response_model=EventIngestResponse | dict[str, str])
async def github_provider_webhook(
    request: Request,
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse | dict[str, str]:
    """接收并验证 GitHub webhook（issues / issue_comment / pull_request）。"""
    raw_body = await request.body()
    headers = _headers_to_lower_dict(request)

    adapter = GitHubWebhookAdapter(services.settings)
    verified = adapter.verify(raw_body, headers)
    if not verified.ok:
        raise HTTPException(status_code=401, detail=verified.reason)

    payload = _parse_object(raw_body)

    event_type = str(headers.get("x-github-event", "")).strip().lower()
    if event_type in {"ping"}:
        return {"status": "ok"}

    try:
        event_request = adapter.normalize(payload, event_type=event_type or "event")
    except (TypeError, ValueError, OverflowError) as exc:
        raise HTTPException(400, "invalid_github_payload") from exc
    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider="github",
        event_request=event_request,
        dedup_key=verified.dedup_key,
    )


@router.post("/providers/gmail", response_model=EventIngestResponse)
async def gmail_provider_webhook(
    request: Request,
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收并验证 Gmail Pub/Sub 推送。"""
    headers = _headers_to_lower_dict(request)
    adapter = GmailWebhookAdapter(services.settings)
    verified = adapter.verify(headers)
    if not verified.ok:
        raise HTTPException(status_code=401, detail=verified.reason)

    payload = _parse_object(await request.body())

    event_request, dedup_key = adapter.normalize(payload)
    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider="gmail",
        event_request=event_request,
        dedup_key=dedup_key,
    )


@router.post("/providers/google-calendar", response_model=EventIngestResponse)
async def google_calendar_provider_webhook(
    request: Request,
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收并验证 Google Calendar 推送。"""
    headers = _headers_to_lower_dict(request)
    adapter = GoogleCalendarWebhookAdapter(services.settings)
    verified = adapter.verify(headers)
    if not verified.ok:
        raise HTTPException(status_code=401, detail=verified.reason)

    body = await request.body()
    payload = _parse_object(body) if body else {}

    event_request = adapter.normalize(headers, payload)
    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider="google-calendar",
        event_request=event_request,
        dedup_key=verified.dedup_key,
    )


@router.post("/custom/{provider}", response_model=EventIngestResponse)
async def custom_provider_webhook(
    provider: str,
    payload: dict[str, Any],
    request: Request,
    webhook_token: str | None = Header(default=None, alias="x-steward-webhook-token"),
    session: AsyncSession = Depends(get_session),
    services: ServiceContainer = Depends(get_services),
) -> EventIngestResponse:
    """接收用户自定义信息源 webhook。"""
    custom = services.integration_config_service.custom_provider(provider)
    if custom is None:
        raise HTTPException(status_code=404, detail="unknown_custom_provider")

    expected_secret = custom.get("webhook_secret", "").strip()
    if not valid_token(
        services.settings, expected_secret or services.settings.webhook_shared_secret, webhook_token
    ):
        raise HTTPException(status_code=401, detail="invalid_custom_webhook_secret")

    channel = custom.get("source", "custom")
    event_request = _normalize_channel(channel, payload)

    normalized_provider = str(custom.get("provider", provider)).strip().lower()
    if normalized_provider and not event_request.source_ref.startswith(f"{normalized_provider}:"):
        event_request.source_ref = f"{normalized_provider}:{event_request.source_ref}"
    if event_request.actor in {channel, "custom"}:
        event_request.actor = normalized_provider or event_request.actor
    if normalized_provider and normalized_provider not in event_request.entities:
        event_request.entities.append(normalized_provider)

    dedup_key = (
        str(payload.get("event_id", ""))
        or str(payload.get("id", ""))
        or str(payload.get("message_id", ""))
        or None
    )

    return await _ingest_with_backpressure(
        request=request,
        session=session,
        services=services,
        provider=f"custom:{normalized_provider or provider}",
        event_request=event_request,
        dedup_key=dedup_key,
    )
