"""端侧探测命令、菜单栏状态和通知的离线测试。"""

import subprocess
from unittest.mock import MagicMock

import httpx
import pytest
import respx

from steward.macos import menu_bar
from steward.screen_sensor.cli import build_screen_sensor


def _output(text):
    return subprocess.CompletedProcess([], 0, stdout=text, stderr="")


@pytest.mark.parametrize("platform", ["Linux", "Darwin", "Windows"])
def test_sensor_timeout(monkeypatch, platform):
    """所有平台限制子进程运行时间并上报同一错误。"""
    monkeypatch.setenv("DISPLAY", ":1")
    monkeypatch.setattr("shutil.which", lambda name: name)

    def timeout(args, **opts):
        assert opts["timeout"] == 5
        raise subprocess.TimeoutExpired(args, 5)

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(RuntimeError, match="sensor_command_timeout"):
        build_screen_sensor(system_name=platform)._read_frontmost_window()


def test_sensor_metadata(monkeypatch):
    """模拟 Linux 窗口工具回退和其他平台标题解析。"""
    monkeypatch.setattr("shutil.which", lambda name: name)
    monkeypatch.setenv("DISPLAY", ":1")
    run = MagicMock(
        side_effect=[
            _output(text)
            for text in [
                "0x01",
                'WM_NAME(STRING) = "window"\nWM_CLASS(STRING) = "editor", "Code"',
                "0x0",
                "123",
                "notes",
                "",
                "42",
                "/bin/demo",
                "Mac||Text",
                "Windows||Test",
            ]
        ]
    )
    monkeypatch.setattr(subprocess, "run", run)
    linux = build_screen_sensor(system_name="Linux")
    assert linux._read_frontmost_window().app_name == "Code"
    assert linux._read_frontmost_window().app_name == "demo"
    assert build_screen_sensor(system_name="Darwin")._read_frontmost_window().window_title == "Text"
    assert (
        build_screen_sensor(system_name="Windows")._read_frontmost_window().window_title == "Test"
    )
    monkeypatch.delenv("DISPLAY")
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    with pytest.raises(RuntimeError, match="wayland_no_x11_bridge"):
        linux._read_frontmost_window()


@respx.mock
def test_menu_refresh_and_decisions(monkeypatch):
    """无 macOS 依赖时使用模拟菜单，覆盖离线恢复、变更通知和操作失败。"""
    ui = MagicMock()
    monkeypatch.setattr(menu_bar, "rumps", ui)
    base = "https://local.invalid"
    snapshot = {
        "pending_confirmations": [{"plan_id": str(i), "human_summary": "check"} for i in range(7)],
        "open_conflicts": [{"conflict_id": "a"}],
    }
    route = respx.get(base + "/api/v1/dashboard/snapshot").mock(
        side_effect=[
            httpx.Response(200, json={}),
            httpx.Response(200, json=snapshot),
            httpx.Response(200, json=snapshot),
            httpx.Response(503),
            httpx.Response(200, json={}),
        ]
    )
    app = menu_bar.StewardMenuBarApp(base + "/", refresh_seconds=1)
    app.run()
    assert app._app.title == "Steward" and app._refresh_seconds == 5
    app._on_timer(None)
    assert app._app.title == "Steward (7)" and ui.notification.call_count == 3
    app._on_refresh_click(None)
    assert ui.notification.call_count == 3
    confirm = respx.post(base + "/api/v1/plans/p/confirm").respond(json={"state": "GATED"})
    reject = respx.post(base + "/api/v1/plans/p/reject").respond(409)
    app._build_plan_callback("p", "confirm")(None)
    assert confirm.called and app._app.title == "Steward !"
    app._perform_plan_action("p", "reject")
    assert reject.called and app._last_fetch_ok
    app._perform_plan_action("p", "invalid")
    assert route.call_count == 5
    assert any("失败" in c.kwargs["title"] for c in ui.notification.call_args_list)
