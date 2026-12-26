"""离线 Agent 工具边界、轮次控制和结果校验。"""

import asyncio
import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from steward.core.config import Settings
from steward.services.execution_agent import ExecutionAgent
from steward.services.integration_config import IntegrationConfigService
from steward.services.memory_manager import MemoryManager
from steward.services.model_gateway import ModelGateway
from steward.services.tool_registry import ToolRegistry


@pytest.fixture()
def registry(tmp_path):
    """注入临时仓库和独立记忆。"""
    settings = Settings()
    integrations = IntegrationConfigService(settings, ModelGateway(settings))
    memory = MemoryManager(settings.brain_dir)
    memory.ensure_structure()
    return ToolRegistry(integrations, tmp_path, memory)


def _response(content="", calls=()):
    msg = SimpleNamespace(
        content=content,
        model_dump=lambda: {"role": "assistant", "content": content},
        tool_calls=[
            SimpleNamespace(id=str(i), function=SimpleNamespace(name="record_note", arguments=args))
            for i, args in enumerate(calls)
        ],
    )
    return SimpleNamespace(choices=[SimpleNamespace(message=msg)])


@pytest.mark.parametrize(
    "model", ["gpt-4", "openai/gpt-4", "anthropic/claude", "deepseek/deepseek-chat"]
)
async def test_tool_loop(registry, model, monkeypatch, tmp_path):
    """不重复添加模型前缀，非法参数不能触发记忆写入。"""
    complete = AsyncMock(
        side_effect=[
            _response(calls=[None, "[]", "bad", '{"summary":"remember"}']),
            _response("done"),
        ]
    )
    monkeypatch.setitem(sys.modules, "litellm", SimpleNamespace(acompletion=complete))
    agent = ExecutionAgent(registry, Settings(model_default=model))
    result = await agent.execute(
        intent="review", event_summary="note", plan_id="task", extra_context="demo"
    )
    assert result.success and result.summary == "done" and result.turns_used == 2
    kwargs = complete.await_args.kwargs
    assert kwargs["model"] == (model if "/" in model else f"openai/{model}")
    tools = [json.loads(msg["content"]) for msg in kwargs["messages"] if msg["role"] == "tool"]
    assert [x["success"] for x in tools] == [False, False, False, True]
    assert len(MemoryManager(str(tmp_path / "brain")).search("remember")) == 1


@pytest.mark.parametrize(
    ("response", "error"),
    [
        (_response(calls=["{}"]), "max_turns"),
        (_response(), "empty_response"),
        (SimpleNamespace(choices=[]), "empty_choices"),
        (TimeoutError("private"), "TimeoutError"),
    ],
)
async def test_incomplete_agent(registry, monkeypatch, response, error):
    """工具未结束、空结果和异常均不可标记为已完成。"""
    monkeypatch.setitem(
        sys.modules, "litellm", SimpleNamespace(acompletion=AsyncMock(side_effect=[response]))
    )
    result = await ExecutionAgent(registry, Settings(), max_turns=1).execute(
        intent="review", event_summary="item"
    )
    assert not result.success and result.turns_used == 1 and error in str(result)
    assert "private" not in str(result)


async def test_registry_isolation(registry, tmp_path):
    """新工具快照不影响其他运行中的 Agent，未接入的 MCP 明确失败。"""
    registry._integration_config.set_mcp_server_enabled("github", True)
    schemas, executors = registry.snapshot()
    assert "invoke_mcp_github" in {s["function"]["name"] for s in schemas}
    registry._integration_config.set_mcp_server_enabled("github", False)
    assert "invoke_mcp_github" not in {s["function"]["name"] for s in registry.get_tools_schema()}
    old, new = await asyncio.gather(
        registry.execute_tool("invoke_mcp_github", {}, executors),
        registry.execute_tool("invoke_mcp_github", {}),
    )
    assert not old["success"] and "not_implemented" in old["error"]
    assert not new["success"] and "未知工具" in new["error"]
    assert not (await registry.execute_tool("get_repo_context", {"max_files": "bad"}))["success"]
    assert "未检测到" in (await registry.execute_tool("get_repo_context", {}))["context"]
    (tmp_path / "README_CN.md").write_text("summary")
    (tmp_path / "src").mkdir()
    (tmp_path / "src/test.py").touch()
    context = (await registry.execute_tool("get_repo_context", {}))["context"]
    assert "summary" in context and "src/test.py" in context
    assert not (await registry.execute_tool("record_note", {"summary": " "}))["success"]


async def test_all_tools_failed_or_model_dependency_missing(registry, monkeypatch):
    """工具全部失败时不采信模型的完成声明，缺少依赖返回可审计错误。"""
    agent = ExecutionAgent(registry, Settings())
    monkeypatch.setitem(sys.modules, "litellm", None)
    missing = await agent.execute(intent="note", event_summary="event")
    assert not missing.success and missing.detail == "missing_litellm"
    complete = AsyncMock(side_effect=[_response(calls=["{}"]), _response("done")])
    monkeypatch.setitem(sys.modules, "litellm", SimpleNamespace(acompletion=complete))
    failed = await agent.execute(intent="note", event_summary="event")
    assert not failed.success and failed.summary == "all_tool_calls_failed"
