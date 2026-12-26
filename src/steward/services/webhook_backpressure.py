"""Webhook 反压控制服务。"""

from __future__ import annotations

import asyncio
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta


@dataclass(slots=True)
class BackpressureAdmission:
    """反压准入结果。"""

    accepted: bool
    duplicate: bool
    reason: str


class WebhookBackpressureService:
    """提供并发、速率与去重三层反压保护。"""

    def __init__(
        self,
        *,
        max_inflight_per_provider: int = 12,
        max_events_per_window: int = 120,
        window_seconds: int = 10,
        dedup_ttl_seconds: int = 120,
        max_dedup_entries: int = 10000,
    ) -> None:
        self._max_inflight_per_provider = max_inflight_per_provider
        self._max_events_per_window = max_events_per_window
        self._window = timedelta(seconds=window_seconds)
        self._dedup_ttl = timedelta(seconds=dedup_ttl_seconds)

        self._max_entries = max(1, max_dedup_entries)
        self._lock = asyncio.Lock()
        self._inflight: dict[str, int] = defaultdict(int)
        self._recent_events: dict[str, deque[datetime]] = defaultdict(deque)
        self._pending: set[tuple[str, str]] = set()
        self._dedup_cache: dict[tuple[str, str], datetime] = {}

    async def admit(self, provider: str, dedup_key: str | None) -> BackpressureAdmission:
        """尝试接纳请求。"""
        now = datetime.now(UTC)
        async with self._lock:
            self._cleanup(now)

            if dedup_key:
                dedup_token = (provider, dedup_key)
                if dedup_token in self._pending:
                    return BackpressureAdmission(False, True, "in_progress")
                if dedup_token in self._dedup_cache:
                    return BackpressureAdmission(
                        accepted=False,
                        duplicate=True,
                        reason="duplicate_event",
                    )

            events = self._recent_events[provider]
            if len(events) >= self._max_events_per_window:
                return BackpressureAdmission(
                    accepted=False,
                    duplicate=False,
                    reason="rate_limited",
                )

            if self._inflight[provider] >= self._max_inflight_per_provider:
                return BackpressureAdmission(
                    accepted=False,
                    duplicate=False,
                    reason="inflight_limited",
                )

            self._inflight[provider] += 1
            events.append(now)
            if dedup_key:
                self._pending.add((provider, dedup_key))

            return BackpressureAdmission(accepted=True, duplicate=False, reason="admitted")

    async def release(
        self, provider: str, dedup_key: str | None = None, *, succeeded: bool = True
    ) -> None:
        """结束处理，仅对成功入库的事件开始计算去重期限。"""
        async with self._lock:
            if dedup_key:
                token = (provider, dedup_key)
                self._pending.discard(token)
                if succeeded:
                    if len(self._dedup_cache) >= self._max_entries:
                        self._dedup_cache.pop(next(iter(self._dedup_cache)))
                    self._dedup_cache[token] = datetime.now(UTC) + self._dedup_ttl
            current = self._inflight.get(provider, 0)
            if current > 1:
                self._inflight[provider] = current - 1
            else:
                self._inflight.pop(provider, None)

    def _cleanup(self, now: datetime) -> None:
        """清理窗口和去重缓存。"""
        for provider, events in list(self._recent_events.items()):
            while events and now - events[0] > self._window:
                events.popleft()
            if not events:
                del self._recent_events[provider]

        # 固定 TTL，字典按写入顺序排列，无需每次遍历全部有效键。
        while self._dedup_cache:
            oldest = next(iter(self._dedup_cache))
            if self._dedup_cache[oldest] > now:
                break
            del self._dedup_cache[oldest]
