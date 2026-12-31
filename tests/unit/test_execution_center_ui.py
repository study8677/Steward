from pathlib import Path


def test_active_metric_label_differs_from_running_status() -> None:
    executions_js = (
        Path(__file__).resolve().parents[2]
        / "src"
        / "steward"
        / "ui"
        / "static"
        / "executions.js"
    ).read_text(encoding="utf-8")

    assert 'metric_running: "In progress"' in executions_js
    assert 'metric_running: "Running"' not in executions_js
