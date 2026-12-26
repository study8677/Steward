"""Dispatch plans into Celery execution workers."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from steward.core.logging import get_logger
from steward.domain.enums import PlanState
from steward.infra.db.models import ActionPlan, DecisionLog, ExecutionDispatch
from steward.runtime.execution.celery_app import celery_app

logger = get_logger(component="execution_dispatcher")


@dataclass(slots=True)
class ExecutionDispatchResult:
    """Execution dispatch result."""

    dispatch_id: str
    status: str


class ExecutionDispatcher:
    """Create dispatch records and enqueue worker jobs."""

    async def dispatch_plan(
        self,
        session: AsyncSession,
        *,
        plan: ActionPlan,
        trigger_reason: str,
    ) -> ExecutionDispatchResult:
        """Create one dispatch row and enqueue Celery execution."""
        dispatch = ExecutionDispatch(
            plan_id=plan.plan_id,
            status="queued",
            trigger_reason=trigger_reason[:120],
        )
        session.add(dispatch)
        await session.flush()

        plan.dispatch_id = dispatch.dispatch_id
        plan.execution_status = "queued"
        await session.flush()

        session.info.setdefault("pending_dispatches", []).append((plan, dispatch))
        return ExecutionDispatchResult(dispatch.dispatch_id, "queued")


async def commit_and_publish(session: AsyncSession) -> None:
    """提交事件及关联计划后才允许 worker 读取，失败时只更新尚未开始的任务。"""
    pending = session.info.pop("pending_dispatches", [])
    await session.commit()
    for plan, dispatch in pending:
        # 回滚会移除新增对象，但 session.info 会跨事务保留。
        if dispatch not in session:
            continue
        try:
            await asyncio.to_thread(
                celery_app.send_task, "steward.dispatch_plan", args=[dispatch.dispatch_id]
            )
        except Exception as exc:
            reason = f"dispatch_enqueue_failed:{type(exc).__name__}"
            logger.error(
                "execution_dispatch_enqueue_failed", dispatch_id=dispatch.dispatch_id, error=reason
            )
            claimed = await session.scalar(
                update(ExecutionDispatch)
                .where(
                    ExecutionDispatch.dispatch_id == dispatch.dispatch_id,
                    ExecutionDispatch.status == "queued",
                )
                .values(status="failed", finished_at=datetime.now(UTC))
                .returning(ExecutionDispatch.dispatch_id)
            )
            if claimed:
                plan.state = PlanState.FAILED.value
                plan.execution_status = "failed"
                plan.last_error = reason
                session.add(
                    DecisionLog(
                        plan_id=plan.plan_id,
                        gate_result="auto",
                        state_from="GATED",
                        state_to="FAILED",
                        reason=reason,
                        outcome="failed",
                    )
                )
            await session.commit()
