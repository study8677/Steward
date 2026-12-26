"""真实 SQLite 事务、异步派发、审批和执行审计回归。"""

import json
import sqlite3
import threading
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from freezegun import freeze_time
from sqlalchemy import select, text, update

from steward.core.config import get_settings
from steward.domain.schemas import RouteDecision
from steward.infra.db.models import ActionPlan, ExecutionDispatch, WaitingTrigger
from steward.infra.db.session import db
from steward.runtime.execution.attempt_store import AttemptStore
from steward.runtime.execution.celery_app import celery_app
from steward.runtime.execution.tasks import dispatch_plan, retry_step
from steward.services.execution_agent import ExecutionAgent, ExecutionResult


def _event(client, summary, ref="ticket"):
    response = client.post("/api/v1/events/ingest", json={"summary": summary, "source_ref": ref})
    assert response.status_code == 200
    return response.json()


@pytest.fixture()
def queue(client, tmp_path, monkeypatch):
    """假 broker 通过独立数据库连接验证提交顺序。"""
    services = client.app.state.services
    monkeypatch.setattr(services.action_runner_service, "_execution_enabled", True)
    sent = []

    def capture(name, args):
        with closing(sqlite3.connect(tmp_path / "steward-test.db")) as conn, conn:
            row = conn.execute(
                "select status from execution_dispatches where dispatch_id=?", args
            ).fetchone()
            sent.append((name, args[0], row, threading.get_ident()))

    monkeypatch.setattr(celery_app, "send_task", capture)
    return sent


def test_dispatch_worker_lifecycle(client, queue, tmp_path, monkeypatch):
    """跨 asyncio.run 连续任务、重投、第三方异常和终态审计。"""
    path = tmp_path / "steward-test.db"
    observations = []

    async def execute(self, *, plan_id, **kwargs):
        with closing(sqlite3.connect(path, timeout=0.2)) as conn, conn:
            conn.execute("begin immediate")
            state = conn.execute(
                "select state from action_plans where plan_id=?", (plan_id,)
            ).fetchone()
            observations.append(state)
        if len(observations) == 3:
            raise TimeoutError("private upstream data")
        return ExecutionResult(
            len(observations) == 1, "completed" if len(observations) == 1 else "incomplete", "", 1
        )

    monkeypatch.setattr(ExecutionAgent, "execute", execute)
    for i, status in enumerate(["succeeded", "failed", "failed"]):
        event = _event(client, "review notes", f"ticket-{i}")
        dispatch = event["dispatch_id"]
        assert queue[-1][:3] == ("steward.dispatch_plan", dispatch, ("queued",))
        assert queue[-1][3] != client.portal.call(threading.get_ident)
        assert client.post(f"/api/v1/plans/{event['plan_id']}/confirm").status_code == 409
        dispatch_plan(dispatch)
        dispatch_plan(dispatch)
        for lang in ("zh", "en"):
            items = client.get(f"/api/v1/dashboard/executions?lang={lang}").json()["items"]
            row = next(r for r in items if r["dispatch_id"] == dispatch)
            assert row["plan_state"] == status.upper()
            assert row["dispatch_status"] == row["execution_status"] == status
            assert row["finished_at"] and row["started_at"]
            (attempt,) = row["attempts"]
            assert attempt["status"] == status and not attempt["retryable"]
            assert "private upstream data" not in str(row)
        for decision in ("confirm", "reject"):
            assert client.post(f"/api/v1/plans/{event['plan_id']}/{decision}").status_code == 409
    assert observations == [("RUNNING",)] * 3
    assert len(queue) == 3


@pytest.mark.parametrize(
    ("status", "state", "expected"),
    [
        ("retrying", "GATED", "retrying"),
        ("retrying", "RUNNING", "retrying"),
        ("retrying", "FAILED", "retrying"),
        ("queued", "RUNNING", "failed"),
        ("queued", "FAILED", "failed"),
    ],
)
def test_worker_claim_guards(client, queue, monkeypatch, status, state, expected):
    """重投不触碰 retrying 记录，queued 任务仍须通过 GATED 守卫。"""
    execute = AsyncMock()
    monkeypatch.setattr(ExecutionAgent, "execute", execute)
    event = _event(client, "review notes")
    dispatch_id = event["dispatch_id"]

    async def prepare_dispatch():
        async with db.session_factory() as session:
            plan = await session.get(ActionPlan, event["plan_id"])
            plan.state = state
            if status == "retrying":
                dispatch = await session.get(ExecutionDispatch, dispatch_id)
                await AttemptStore().add_retry(session, dispatch)
            await session.commit()

    client.portal.call(prepare_dispatch)
    dispatch_plan(dispatch_id)
    retry_step(dispatch_id)
    execute.assert_not_awaited()
    (row,) = client.get("/api/v1/dashboard/executions").json()["items"]
    assert row["plan_state"] == state and row["dispatch_status"] == expected
    assert not row["started_at"] and not row["attempts"]
    assert bool(row["finished_at"]) == (expected == "failed")


def test_rolled_back_dispatch_is_not_published(client, queue):
    """同一会话回滚后再次提交时只派发新事务内的任务。"""
    from steward.runtime.execution.dispatcher import ExecutionDispatcher, commit_and_publish

    pid = _event(client, "payment")["plan_id"]

    async def retry():
        dispatcher = ExecutionDispatcher()
        async with db.session_factory() as session:
            plan = await session.get(ActionPlan, pid)
            await dispatcher.dispatch_plan(session, plan=plan, trigger_reason="aborted")
            await session.rollback()
            await session.refresh(plan)
            current = await dispatcher.dispatch_plan(session, plan=plan, trigger_reason="retry")
            await commit_and_publish(session)
            return current.dispatch_id

    committed = client.portal.call(retry)
    assert [item[1] for item in queue] == [committed]


def test_publish_failure(client, queue, monkeypatch):
    """入队失败不留下 GATED 状态或可被再次确认的计划。"""

    def fail(*args, **kwargs):
        raise ConnectionError("broker")

    monkeypatch.setattr(celery_app, "send_task", fail)
    event = _event(client, "internal note")
    assert event["execution_status"] == "failed"
    (row,) = client.get("/api/v1/dashboard/executions").json()["items"]
    assert row["plan_state"] == "FAILED" and row["dispatch_status"] == "failed"
    assert row["last_error"] == "dispatch_enqueue_failed:ConnectionError"
    assert client.post(f"/api/v1/plans/{event['plan_id']}/reject").status_code == 409


@freeze_time("2026-03-01T12:00:00Z", real_asyncio=True)
def test_resume_once_and_expiry(client, queue):
    """活跃触发器只恢复一次，过期计划交由超时扫描处理。"""
    event = _event(client, "等待回复")
    assert event["execution_status"] == "waiting" and queue == []
    services = client.app.state.services

    async def resume():
        from steward.runtime.execution.dispatcher import commit_and_publish

        async with db.session_factory() as session:
            count = await services.waiting_service.resume_by_match_key(session, "ticket")
            await commit_and_publish(session)
            return count

    assert client.portal.call(resume) == 1
    assert client.portal.call(resume) == 0
    assert len(queue) == 1
    expired = _event(client, "等待外部条件", "expired")

    async def timeout():
        past = datetime.now(UTC) - timedelta(seconds=5)
        trigger = WaitingTrigger.plan_id == expired["plan_id"]
        async with db.session_factory() as session:
            await session.execute(update(WaitingTrigger).where(trigger).values(expires_at=past))
            await session.execute(
                update(ActionPlan)
                .where(ActionPlan.plan_id == expired["plan_id"])
                .values(wait_timeout_at=past)
            )
            await session.commit()
        async with db.session_factory() as session:
            assert await services.waiting_service.resume_by_match_key(session, "expired") == 0
            assert await services.waiting_service.scan_timeouts(session) == 1
            assert (
                await session.scalar(select(WaitingTrigger.trigger_status).where(trigger))
                == "expired"
            )
            await session.commit()

    client.portal.call(timeout)
    assert len(queue) == 1
    assert (
        client.post(f"/api/v1/plans/{expired['plan_id']}/reject").json()["execution_status"]
        == "rejected"
    )


def test_disabled_conflict_and_feedback(client):
    """对方不可逆仍升级冲突，拒绝后禁止改写，孤儿反馈返回 404。"""
    assert _event(client, "review note", "other")["execution_status"] == "disabled"
    assert _event(client, "PAYMENT")["gate_result"] == "confirm"
    second = _event(client, "normal review")
    assert second["gate_result"] == "confirm"
    conflicts = client.get("/api/v1/dashboard/snapshot").json()["open_conflicts"]
    assert conflicts[0]["resolution"] == "escalate"
    pid = second["plan_id"]
    assert client.post(f"/api/v1/plans/{pid}/reject").json()["state"] == "FAILED"
    assert client.post(f"/api/v1/plans/{pid}/confirm").status_code == 409
    for decision in ("confirm", "reject"):
        assert client.post(f"/api/v1/plans/missing/{decision}").status_code == 404
    assert (
        client.post(
            "/api/v1/feedback", json={"plan_id": "unknown", "feedback_type": "approve"}
        ).status_code
        == 404
    )

    async def pragmas():
        async with db.session_factory() as session:
            assert await session.scalar(text("pragma foreign_keys")) == 1

    client.portal.call(pragmas)


def test_space_reactivation_persists(client, tmp_path, monkeypatch):
    """在不同事务和连接中验证 JSON 列及空间复活。"""
    event = _event(client, "first")
    path = tmp_path / "steward-test.db"
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.execute("update context_spaces set state='archived'")
    decision = RouteDecision(target=event["space_id"], confidence=0.95, reason="overlap")
    monkeypatch.setattr(
        client.app.state.services.model_gateway, "route_space", AsyncMock(return_value=decision)
    )
    other = _event(client, "next")
    with closing(sqlite3.connect(path)) as conn, conn:
        ids, state = conn.execute("select evidence_events,state from context_spaces").fetchone()
        assert json.loads(ids) == [event["event_id"], other["event_id"]] and state == "active"


@pytest.mark.parametrize(
    ("summary", "risk", "priority", "gate"),
    [
        ("DELETE record p0", "high", "P0", "confirm"),
        ("Payment due", "high", "P1", "confirm"),
        ("MERGE PR", "medium", "P2", "brief"),
        ("删除项目", "high", "P1", "confirm"),
    ],
)
def test_model_cannot_lower_risk(client, tmp_path, monkeypatch, summary, risk, priority, gate):
    """模型不能把确定性风险和不可逆性降级。"""
    proposal = {
        "risk_level": "low",
        "priority": "P2",
        "reversibility": "reversible",
        "requires_confirmation": False,
    }
    monkeypatch.setattr(
        client.app.state.services.model_gateway,
        "plan_event_execution",
        AsyncMock(return_value=proposal),
    )
    assert _event(client, summary)["gate_result"] == gate
    with closing(sqlite3.connect(tmp_path / "steward-test.db")) as conn, conn:
        assert conn.execute("select risk_level,priority from task_candidates").fetchone() == (
            risk,
            priority,
        )
        if risk == "high":
            assert conn.execute(
                "select reversibility,requires_confirmation from action_plans"
            ).fetchone() == ("irreversible", 1)


@pytest.mark.parametrize(
    "proposal",
    [
        {"requires_confirmation": True},
        {"steps": []},
        {"steps": [{"connector": "local", "action_type": "noop"}]},
    ],
)
def test_manual_gate_blocks_auto(client, queue, monkeypatch, proposal):
    """模型、编译失败及执行策略都可以强制确认。"""
    monkeypatch.setattr(
        client.app.state.services.model_gateway,
        "plan_event_execution",
        AsyncMock(return_value=proposal),
    )
    plan = _event(client, "review")
    assert plan["gate_result"] == "confirm" and not queue
    result = client.post(f"/api/v1/plans/{plan['plan_id']}/confirm").json()
    if "steps" in proposal:
        assert result["execution_status"] == "failed" and not queue
    else:
        assert result["execution_status"] == "queued" and len(queue) == 1


def test_migration_roundtrip(tmp_path, monkeypatch):
    """百分号 URL、升级、回滚并重建独立队列索引。"""
    from alembic import command
    from alembic.config import Config

    path = tmp_path / "migrate%25.db"
    monkeypatch.setenv("STEWARD_DATABASE_URL", f"sqlite+aiosqlite:///{path}")
    get_settings.cache_clear()
    # 不让 Alembic 的 fileConfig 重置 pytest 日志处理器。
    monkeypatch.setattr("logging.config.fileConfig", lambda *args, **kwargs: None)
    monkeypatch.chdir(tmp_path)
    root = Path(__file__).resolve().parents[2]
    config = Config(root / "alembic.ini")
    for missing_index in (False, True):
        command.upgrade(config, "head")
        with closing(sqlite3.connect(path)) as conn, conn:
            assert "ix_execution_dispatches_queued_at" in {
                row[1] for row in conn.execute("pragma index_list(execution_dispatches)")
            }
            if missing_index:
                conn.execute("drop index ix_execution_dispatches_queued_at")
        command.downgrade(config, "base")
        with closing(sqlite3.connect(path)) as conn, conn:
            assert not conn.execute("pragma table_info(execution_dispatches)").fetchall()


def test_own_comment_is_observation_only(client, queue, monkeypatch):
    """自己的评论不重新规划、不调用模型，执行轨迹可打开真实笔记。"""
    gateway = client.app.state.services.model_gateway
    monkeypatch.setattr(gateway, "is_github_actor_self", AsyncMock(return_value=True))
    plan = AsyncMock(side_effect=AssertionError("should not plan a reply"))
    monkeypatch.setattr(gateway, "plan_event_execution", plan)
    event = client.post(
        "/api/v1/events/ingest",
        json={
            "source": "github",
            "source_ref": "a/b#5",
            "summary": "a reply",
            "actor": "bot",
            "entities": ["issue_comment"],
        },
    ).json()
    plan.assert_not_awaited()
    dispatch_plan(event["dispatch_id"])
    (row,) = client.get("/api/v1/dashboard/executions").json()["items"]
    (attempt,) = row["attempts"]
    assert attempt["status"] == "succeeded"
    assert "Skip self-generated" in client.get(attempt["record_url"]).text


def test_pending_dashboard_visibility(client, queue):
    """简报要求确认的计划必须可操作，已排队的计划不能重复出现。"""
    medium = _event(client, "MERGE changes", "a")
    high = _event(client, "PAYMENT", "b")

    def pending():
        return {
            p["plan_id"]
            for p in client.get("/api/v1/dashboard/snapshot").json()["pending_confirmations"]
        }

    assert pending() == {medium["plan_id"], high["plan_id"]}
    assert client.post(f"/api/v1/plans/{high['plan_id']}/confirm").status_code == 200
    assert pending() == {medium["plan_id"]}


def test_high_risk_policy_and_local_budget(client, monkeypatch):
    """多来源计数去重，白名单与撤销保护缺一不可，预算按上海日界。"""
    from steward.domain.enums import RiskLevel
    from steward.infra.db.models import ContextEvent, ContextSpace

    services = client.app.state.services
    gate = services.policy_gate_service
    event = _event(client, "review")

    async def verify():
        async with db.session_factory() as session:
            plan = await session.get(ActionPlan, event["plan_id"])

            async def reason(confidence=0.99):
                return (await gate.evaluate(session, plan, RiskLevel.HIGH, confidence))[1]

            assert await reason(0.2) == "high_risk_confidence_below_threshold"
            assert await reason() == "high_risk_not_whitelisted"
            plan.steps = [{"action_type": "delete_external_record"}]
            assert await reason() == "restricted_action"
            plan.steps = [{"action_type": "internal_status_transition"}]
            assert await reason() == "high_risk_missing_rollback"
            plan.rollback = [{"action_type": "undo"}]
            space = await session.get(ContextSpace, event["space_id"])
            for source, expected in [
                ("manual", "high_risk_insufficient_evidence"),
                ("chat", "high_risk_whitelisted"),
            ]:
                extra = ContextEvent(source=source)
                session.add(extra)
                await session.flush()
                space.evidence_events = [*space.evidence_events, extra.event_id]
                assert await reason() == expected

    client.portal.call(verify)
    monkeypatch.setattr(services.settings, "interruption_budget_per_day", 1)
    with freeze_time("2026-03-01T15:55:00Z", real_asyncio=True):
        assert _event(client, "payment", "bill")["gate_result"] == "confirm"
        assert _event(client, "before", "prev")["gate_result"] == "brief"
    with freeze_time("2026-03-01T16:30:00Z", real_asyncio=True):
        assert _event(client, "after", "next")["gate_result"] == "auto"


def test_brief_completion_is_terminal(client, queue, monkeypatch):
    """等待、已入队和失败都不能被摘要误报为已完成。"""
    _event(client, "等待回复", "wait")
    _event(client, "payment", "wait")
    _event(client, "payment", "bill")
    event = _event(client, "review", "other")
    for level in ("simple", "medium", "rich"):
        assert (
            client.put("/api/v1/briefs/settings", json={"content_level": level}).status_code == 200
        )
        sections = client.get("/api/v1/briefs/latest").json()["sections"]
        assert sections[0]["items"] == ["无"]
        assert "Plan " in sections[1]["items"][0]
        assert "escalate" in sections[2]["items"][0]
        assert "待确认" in sections[3]["items"][0]
        assert "成功" not in sections[3]["items"][0]
    monkeypatch.setattr(
        ExecutionAgent,
        "execute",
        AsyncMock(
            side_effect=[
                ExecutionResult(False, "error", "", 1),
                ExecutionResult(True, "done", "", 1),
            ]
        ),
    )
    dispatch_plan(event["dispatch_id"])
    assert client.get("/api/v1/briefs/latest").json()["sections"][0]["items"] == ["无"]
    dispatch_plan(_event(client, "review", "success")["dispatch_id"])
    assert "成功" in client.get("/api/v1/briefs/latest").json()["sections"][0]["items"][0]
    assert client.put("/api/v1/briefs/settings", json={"frequency_hours": True}).status_code == 422


def test_irreversible_secondary_effect(client, tmp_path):
    """冲突另一方的非首个效果即便资源不同也应升级。"""
    from steward.infra.db.models import PlanEffect

    first = _event(client, "merge pr")

    async def add_effect():
        async with db.session_factory() as session:
            session.add(
                PlanEffect(
                    plan_id=first["plan_id"],
                    resource_key="another",
                    operation="delete",
                    reversibility="irreversible",
                )
            )
            await session.commit()

    client.portal.call(add_effect)
    assert _event(client, "review")["gate_result"] == "confirm"


def test_cli_dispatch_after_commit(client, queue, tmp_path, monkeypatch):
    """独立 CLI 会话复用审批和提交后发布路径。"""
    from typer.testing import CliRunner

    from steward import cli
    from steward.infra.db.session import Database

    pid = _event(client, "payment")["plan_id"]
    other = _event(client, "payment", "other")["plan_id"]
    monkeypatch.setattr(cli, "db", Database())
    monkeypatch.setattr(get_settings(), "execution_enabled", True)
    runner = CliRunner()
    result = runner.invoke(cli.app, ["confirm", pid])
    assert result.exit_code == 0 and pid in result.stdout and len(queue) == 1
    result = runner.invoke(cli.app, ["reject", other])
    assert result.exit_code == 0 and "FAILED" in result.stdout
    result = runner.invoke(cli.app, ["brief"])
    assert result.exit_code == 0 and "Steward Brief" in result.stdout
