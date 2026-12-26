"""测试公共夹具。"""

from __future__ import annotations

import os
from collections.abc import Generator
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from steward.core.config import Settings, get_settings
from steward.main import app


@pytest.fixture(autouse=True)
def isolated_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """隔离用户配置、模型请求、技能和用户记忆。"""
    for key in list(os.environ):
        if key.startswith(("STEWARD_", "OTEL_")):
            monkeypatch.delenv(key)
    monkeypatch.setitem(Settings.model_config, "env_file", None)
    config_dir = Path(__file__).resolve().parents[1] / "config"
    monkeypatch.setenv("STEWARD_POLICY_FILE", str(config_dir / "policy.yaml"))
    monkeypatch.setenv("STEWARD_CONNECTOR_SPECS_DIR", str(config_dir / "connectors"))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    monkeypatch.setenv("STEWARD_BRAIN_DIR", str(tmp_path / "brain"))
    monkeypatch.setenv("STEWARD_EXECUTION_ENABLED", "false")
    monkeypatch.setenv(
        "STEWARD_INTEGRATION_RUNTIME_FILE", str(tmp_path / "integrations.runtime.json")
    )
    monkeypatch.setenv("STEWARD_BRIEF_RUNTIME_FILE", str(tmp_path / "brief.runtime.json"))
    skill = tmp_path / "codex/skills/gh-fix-ci/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("# gh-fix-ci")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Generator[TestClient]:
    """返回绑定 sqlite 测试数据库的客户端。"""

    async def offline(self, request):
        raise httpx.ConnectError("offline", request=request)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", offline)
    db_path = tmp_path / "steward-test.db"
    model_config_path = tmp_path / "model.yaml"
    model_config_path.write_text(
        "\n".join(
            [
                "model:",
                '  base_url: "http://127.0.0.1:9"',
                '  api_key: "test-key"',
                '  api_key_env: ""',
                '  router: "test-router"',
                '  default: "test-default"',
                '  fallback: "test-fallback"',
                "  timeout_ms: 50",
                "  max_retries: 0",
                "  router_min_confidence: 0.70",
                "",
            ]
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("STEWARD_DATABASE_URL", f"sqlite+aiosqlite:///{db_path}")
    monkeypatch.setenv("STEWARD_ENABLE_SCHEDULER", "false")
    monkeypatch.setenv("STEWARD_MODEL_CONFIG_FILE", str(model_config_path))
    monkeypatch.setenv("STEWARD_EMAIL_WEBHOOK_SECRET", "email-secret")
    monkeypatch.setenv("STEWARD_GITHUB_WEBHOOK_SECRET", "github-test-secret")
    monkeypatch.setenv("STEWARD_SLACK_SIGNING_SECRET", "slack-test-secret")
    monkeypatch.setenv("STEWARD_GMAIL_PUBSUB_VERIFICATION_TOKEN", "gmail-token")
    monkeypatch.setenv("STEWARD_GOOGLE_CALENDAR_CHANNEL_TOKEN", "calendar-token")

    get_settings.cache_clear()
    with TestClient(app) as test_client:
        yield test_client
    get_settings.cache_clear()
