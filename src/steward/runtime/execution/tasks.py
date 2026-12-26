"""Celery tasks for asynchronous plan execution."""

from __future__ import annotations

import asyncio
from time import perf_counter

from sqlalchemy import update

from steward.core.config import get_settings
from steward.core.logging import configure_logging
from steward.core.model_config import enforce_model_config
from steward.domain.enums import DecisionOutcome, GateResult, PlanState
from steward.infra.db.models import ActionPlan, ExecutionDispatch, TaskCandidate
from steward.infra.db.session import Database
from steward.runtime.execution.attempt_store import AttemptStore
from steward.runtime.execution.celery_app import celery_app
from steward.services.container import ServiceContainer, build_service_container


async def _run_dispatch_async(dispatch_id: str) -> None:
    settings = get_settings()
    enforce_model_config(settings)
    configure_logging(settings.log_level)
    database = Database()
    database.configure(settings.database_url)
    try:
        await _execute(database, build_service_container(settings), dispatch_id)
    finally:
        await database.dispose()


async def _execute(database: Database, services: ServiceContainer, dispatch_id: str) -> None:
    attempt_store = AttemptStore()
    async with database.session_factory() as session:
        dispatch = await session.scalar(
            update(ExecutionDispatch)
            .where(
                ExecutionDispatch.dispatch_id == dispatch_id,
                # Retrying needs its own plan transition before it can be claimed.
                ExecutionDispatch.status == "queued",
            )
            .values(status="running")
            .returning(ExecutionDispatch)
        )
        if dispatch is None:
            return
        plan = await session.get(ActionPlan, dispatch.plan_id, with_for_update=True)
        if plan is None or plan.dispatch_id != dispatch_id or plan.state != PlanState.GATED:
            await attempt_store.mark_dispatch_finished(session, dispatch, status="failed")
            await session.commit()
            return
        task = await session.get(TaskCandidate, plan.task_id)
        intent = task.intent if task is not None else "follow_up"
        await attempt_store.mark_dispatch_started(session, dispatch)
        plan.execution_status = "running"
        plan.state = PlanState.RUNNING.value
        plan.last_error = None
        await session.commit()

        # =====================================================================
        # 唯一执行路径：ExecutionAgent（LiteLLM + Tool Calling ReAct Loop）
        # =====================================================================
        started = perf_counter()
        try:
            step = plan.steps[0]
            payload = step.get("payload", {})
            if not isinstance(payload, dict):
                payload = {}
            source = payload.get("source")
            extra_context = (
                f"来源: {source}, 引用: {payload.get('source_ref', '')}" if source else ""
            )
            observe_only = (
                step.get("connector") == "manual"
                and step.get("action_type") == "record_note"
                and payload.get("intent") == "observe"
            )
            agent_result = await services.execution_agent.execute(
                intent=intent,
                event_summary=str(
                    payload.get("summary")
                    if observe_only
                    else payload.get("event_summary") or f"Plan {plan.plan_id[:8]} — {intent}"
                ),
                plan_id=plan.plan_id,
                extra_context=extra_context,
                observe_only=observe_only,
            )
            success, detail = agent_result.success, agent_result.summary
            error = None if success else "agent_failed"
        except Exception as exc:
            success = False
            error = "agent_exception"
            detail = type(exc).__name__

        duration_ms = int((perf_counter() - started) * 1000)
        status = "succeeded" if success else "failed"
        plan.execution_status = status
        plan.state = PlanState.SUCCEEDED.value if success else PlanState.FAILED.value
        plan.last_error = None if success else f"{error}:{detail[:200]}"
        if success:
            plan.current_step = len(plan.steps)
        await attempt_store.record_attempt(
            session,
            dispatch_id=dispatch_id,
            plan_id=plan.plan_id,
            connector_instance_id="agent",
            step_index=0,
            idempotency_key=f"{dispatch_id}:{dispatch.retry_count}",
            status=status,
            detail=detail[:2000],
            duration_ms=duration_ms,
            error_type=error,
            error_message=plan.last_error,
            retryable=False,
        )
        await attempt_store.mark_dispatch_finished(session, dispatch, status=status)
        await services.decision_log_service.append(
            session,
            plan_id=plan.plan_id,
            gate_result=GateResult.AUTO,
            state_from=PlanState.RUNNING.value,
            state_to=plan.state,
            reason=plan.last_error or f"agent_completed:{detail[:120]}",
            outcome=DecisionOutcome.SUCCEEDED if success else DecisionOutcome.FAILED,
        )
        await session.commit()


@celery_app.task(name="steward.dispatch_plan")
def dispatch_plan(dispatch_id: str) -> None:
    """Run the execution pipeline for a queued dispatch."""
    asyncio.run(_run_dispatch_async(dispatch_id))


@celery_app.task(name="steward.retry_step")
def retry_step(dispatch_id: str) -> None:
    """Use the queued dispatch guard until retry transitions are implemented."""
    asyncio.run(_run_dispatch_async(dispatch_id))


@celery_app.task(name="steward.finalize_plan")
def finalize_plan(dispatch_id: str) -> None:
    """Finalize dispatch state if async workers were interrupted."""
    asyncio.run(_run_dispatch_async(dispatch_id))
