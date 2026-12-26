"""持续集成门禁回归。"""

import shlex
from pathlib import Path

import yaml


def test_ci_quality_gates(tmp_path, monkeypatch):
    """格式、警告和覆盖率检查都必须阻断失败的构建。"""
    monkeypatch.chdir(tmp_path)
    root = Path(__file__).resolve().parents[2]
    workflow = yaml.safe_load((root / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    commands = [
        shlex.split(step["run"])
        for step in workflow["jobs"]["test"]["steps"]
        if "run" in step and not step.get("continue-on-error")
    ]
    assert any(cmd[-4:] == ["ruff", "format", "--check", "."] for cmd in commands)
    (pytest_cmd,) = [cmd for cmd in commands if "pytest" in cmd]
    assert pytest_cmd[pytest_cmd.index("-W") + 1] == "error"
    assert "--cov-fail-under=85" in pytest_cmd
