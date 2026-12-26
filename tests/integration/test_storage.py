"""记忆、运行时配置与数据目录的隔离回归。"""

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from freezegun import freeze_time

from steward.connectors.manual import ManualConnector
from steward.core.config import Settings
from steward.core.storage import atomic_write
from steward.services.brief_preferences import BriefPreferenceService
from steward.services.integration_config import IntegrationConfigService
from steward.services.memory_manager import MemoryManager
from steward.services.model_gateway import ModelGateway
from steward.services.recorder_agent import RecorderAgent


def test_memory_boundaries(client, tmp_path):
    """绝对路径、上级目录和链接都不能越过记忆边界。"""
    root = tmp_path / "brain"
    assert not (tmp_path / ".steward_brain").exists()
    outside = tmp_path / "private.md"
    outside.write_text("private marker")
    journal = root / "journal"
    (journal / "link.md").symlink_to(outside)
    (journal / "directory.md").mkdir()
    (journal / "empty.md").touch()
    (journal / "invalid.md").write_bytes(b"\xff")
    for path in ("..", "../private.md", str(tmp_path), str(journal), "journal/../journal"):
        for endpoint in ("list", "search"):
            assert (
                client.get(
                    f"/api/v1/memory/{endpoint}", params={"subdir": path, "keyword": "private"}
                ).status_code
                == 400
            )
        assert client.get("/api/v1/memory/read", params={"path": path}).status_code == 404
    for filename in ("link.md", "directory.md", "invalid.md"):
        assert client.get(f"/api/v1/dashboard/records/{filename}").status_code == 404
        assert client.get(f"/api/v1/memory/read?path=journal/{filename}").status_code == 404
    assert client.get("/api/v1/dashboard/records/empty.md").status_code == 200
    assert client.get("/api/v1/memory/read?path=journal/empty.md").json()["content"] == ""
    assert client.get("/api/v1/memory/search?keyword=private").json()["results"] == []
    assert "link.md" not in client.get("/api/v1/memory/list?subdir=journal").text
    (root / "rules/rule_test.md").symlink_to(outside)
    assert (
        client.post(
            "/api/v1/memory/write", json={"subdir": "rules", "name": "test", "content": "change"}
        ).status_code
        == 400
    )
    assert outside.read_text() == "private marker"
    (root / "people").rmdir()
    (root / "people").symlink_to(tmp_path)
    assert client.get("/api/v1/memory/list?subdir=people").status_code == 400
    assert (
        client.post(
            "/api/v1/memory/write", json={"subdir": "people", "name": "test", "content": "data"}
        ).status_code
        == 400
    )


def test_memory_contract(client):
    """验证四类记忆可写可搜、检索上限和参数错误。"""
    for directory in ("people", "rules", "projects", "journal"):
        data = {"subdir": directory, "name": "A/B", "content": "Marker"}
        assert client.post("/api/v1/memory/write", json=data).status_code == 200
        (record,) = client.get(f"/api/v1/memory/list?subdir={directory}").json()["files"]
        assert record["path"].startswith(directory + "/")
        assert (
            "Marker"
            in client.get("/api/v1/memory/read", params={"path": record["path"]}).json()["content"]
        )
    assert len(client.get("/api/v1/memory/search?keyword=marker").json()["results"]) == 4
    for endpoint in ("read", "search"):
        assert client.get(f"/api/v1/memory/{endpoint}").status_code == 400
    assert (
        client.post("/api/v1/memory/write", json={**data, "subdir": "unknown"}).status_code == 400
    )


@freeze_time("2026-03-31 16:30:00+00:00")
def test_recorder_local_date_and_names(tmp_path):
    """上海日界和月界一致，实体过滤与日志截断按契约执行。"""
    mgr = MemoryManager(str(tmp_path))
    mgr.ensure_structure()
    recorder = RecorderAgent(mgr)
    entities = ["alice", "github", "a/b", "issue#1", "http://ignore", "x@x", "pr12"]
    recorder.on_space_closed("project", entities, "closed", ["checked"])
    recorder.on_gate_rejected("plan", "high", "rejected")
    recorder.on_important_event("chat", "urgent", entities)
    assert mgr.brain_dir == tmp_path
    assert mgr.search("checked")[0]["file"] == "journal/20260401.md"
    assert mgr.search("urgent")
    assert mgr.list_files("projects")[0]["name"] == "proj_a_b_202604.md"
    assert [f["name"] for f in mgr.list_files("people")] == ["person_alice.md"]
    assert mgr.search("rejected", "rules")
    assert recorder._detect_project("项目", []) == "项目"
    assert recorder._detect_project("other", []) is None
    mgr.write_journal("hit\n" * 60)
    assert len(mgr.search("hit")) == 50
    with pytest.raises(ValueError):
        mgr.write_journal("test", "../../other")
    with pytest.raises(ValueError):
        mgr.write_project_memo("test", "text", "/bad")
    with pytest.raises(ValueError):
        mgr.list_files(pattern="../*.md")


async def test_parallel_notes(tmp_path):
    """并发追加不覆盖同一天已写入的日志。"""
    connector = ManualConnector(str(tmp_path))
    results = await asyncio.gather(
        *(connector.execute({"payload": {"summary": f"note-{i}!"}}) for i in range(30))
    )
    assert all(r.success for r in results)
    assert len(MemoryManager(str(tmp_path)).search("note-")) == 30
    for bad in ({"payload": 1}, {"action_type": "other"}, {}):
        assert not (await connector.execute(bad)).success


def test_skill_discovery_and_redaction(client, tmp_path, monkeypatch):
    """不依赖隐式 HOME，配置持久化保留真实值，API 只展示掩码。"""
    body = client.post(
        "/api/v1/integrations/skills/gh-fix-ci/configure",
        json={"config_values": {"API_KEY": "sensitive", "repo": "owner/repo"}},
    )
    assert body.status_code == 200 and "sensitive" not in body.text
    cfg = tmp_path / "integrations.runtime.json"
    assert cfg.stat().st_mode & 0o777 == 0o600
    assert "sensitive" in cfg.read_text()
    assert "sensitive" not in client.get("/api/v1/skills/catalog").text
    settings = Settings()
    svc = IntegrationConfigService(settings, ModelGateway(settings))
    svc.load_runtime_overrides()
    assert svc.skill_status_item("gh-fix-ci")["config_values"] == {
        "API_KEY": "******",
        "repo": "owner/repo",
    }
    monkeypatch.delenv("CODEX_HOME")
    svc = IntegrationConfigService(settings, ModelGateway(settings))
    assert not svc.has_skill("gh-fix-ci")
    assert "summarize" in {s["skill"] for s in svc.skill_status()}


def test_corrupt_configs_and_normalization(tmp_path, caplog):
    """损坏文件留存原始字节，布尔值不能改变频率。"""
    settings = Settings()
    brief = BriefPreferenceService(settings)
    integrations = IntegrationConfigService(settings, ModelGateway(settings))
    for path, service, raw in [
        (Path(settings.brief_runtime_file), brief, b"[]"),
        (Path(settings.integration_runtime_file), integrations, b"{broken"),
    ]:
        path.write_bytes(raw)
        service.load_runtime_overrides()
        (backup,) = tmp_path.glob(path.name + ".corrupt.*")
        assert backup.read_bytes() == raw and backup.stat().st_mode & 0o777 == 0o600
        assert backup.name in caplog.text
    path = Path(settings.brief_runtime_file)
    path.write_text('{"frequency_hours":true,"content_level":"bad"}')
    brief.load_runtime_overrides()
    assert brief.get_settings().frequency_hours == 4
    path.write_text('{"frequency_hours":"50","content_level":"RICH"}')
    brief.load_runtime_overrides()
    assert brief.get_settings().model_dump() == {"frequency_hours": 24, "content_level": "rich"}
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(lambda i: brief.update_settings(frequency_hours=i), range(1, 21)))
    assert json.loads(path.read_text())["frequency_hours"] == brief.get_settings().frequency_hours
    assert path.stat().st_mode & 0o777 == 0o600


def test_failed_replace_preserves_config(tmp_path, monkeypatch):
    """原子替换失败时保留旧文件并清除临时文件。"""
    path = tmp_path / "runtime"
    atomic_write(path, "original")

    def fail(*args):
        raise OSError

    monkeypatch.setattr(Path, "replace", fail)
    with pytest.raises(OSError):
        atomic_write(path, "changed")
    assert path.read_text() == "original" and not list(tmp_path.glob("tmp*"))


def test_config_roundtrip_and_custom_auth(client, tmp_path):
    """结构化接入配置重启后恢复，不泄露凭据或默许空自定义密钥。"""
    prefix = "/api/v1/integrations"
    assert client.post(prefix + "/missing/join").status_code == 404
    assert client.get(prefix + "/missing").status_code == 404
    assert client.post(prefix + "/missing/test", json={}).status_code == 404
    assert client.post(prefix + "/notes/configure", json={"source": "聊天"}).status_code == 200
    assert client.post(prefix + "/notes/test", json={}).status_code == 409
    assert client.post("/api/v1/webhooks/custom/notes", json={}).status_code == 401
    for name, opts in [
        ("notes", {"source": "chat", "secret": "private"}),
        ("github", {"secret": "private"}),
        ("slack", {"signing_secret": "private"}),
        ("gmail", {"verification_token": "private", "topic": "topic"}),
        ("google-calendar", {"token": "private", "ids": "abc"}),
        ("screen", {"token": "private"}),
    ]:
        assert client.post(f"{prefix}/{name}/configure", json=opts).status_code == 200
        assert client.post(f"{prefix}/{name}/join").status_code == 200
        data = client.get(f"{prefix}/{name}")
        assert "private" not in data.text and data.json()["configured"]
    for name, opts in [
        ("demo", {"transport": "http", "command": "https://example.invalid", "enabled": "yes"}),
        ("other", {"transport": "bad", "url": "my-command"}),
    ]:
        assert client.post(f"{prefix}/mcp/{name}/configure", json=opts).status_code == 200
    assert client.post(prefix + "/mcp/other/disable").status_code == 200
    assert client.post(prefix + "/skills/summarize/disable").status_code == 200
    settings = Settings()
    config = IntegrationConfigService(settings, ModelGateway(settings))
    config.load_runtime_overrides()
    assert config.custom_provider("notes")["webhook_secret"] == "private"
    assert settings.github_webhook_secret == settings.google_calendar_channel_token == "private"
    assert config.mcp_server_status_item("demo")["endpoint"] == "https://example.invalid"
    assert config.mcp_server_status_item("other")["command"] == "my-command"
    assert config.has_mcp_server("demo")
    assert config.skill_status_item("summarize")["enabled"] is False


async def test_config_mask_and_disconnected_skills(tmp_path, monkeypatch):
    """回传掩码及暂时缺少技能目录时都不丢失原始配置。"""
    settings = Settings()
    config = IntegrationConfigService(settings, ModelGateway(settings))
    config.configure_skill(skill="gh-fix-ci", payload={"config_values": {"TOKEN": "private"}})
    masked = config.skill_status_item("gh-fix-ci")
    config.configure_skill(skill="gh-fix-ci", payload=masked)
    monkeypatch.delenv("CODEX_HOME")
    config = IntegrationConfigService(settings, ModelGateway(settings))
    config.load_runtime_overrides()
    assert not config.has_skill("gh-fix-ci")
    assert config.set_skill_enabled("gh-fix-ci", True) is None
    assert (await config.apply_from_natural_language("  ", base_url=""))["applied_fields"] == []
    response = await config.apply_from_natural_language(
        "github webhook secret=demo-secret\nscreen token=s-token", base_url=""
    )
    assert (
        settings.github_webhook_secret == "demo-secret"
        and settings.screen_webhook_secret == "s-token"
    )
    assert "demo-secret" not in str(response)
    assert "private" in Path(settings.integration_runtime_file).read_text()
