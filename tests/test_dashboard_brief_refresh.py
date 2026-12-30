"""Offline tests for keeping the last successful dashboard brief during refresh."""

from __future__ import annotations

import shutil
import subprocess
from html.parser import HTMLParser
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = REPO_ROOT / "src" / "steward" / "ui" / "static"
DASHBOARD_JS = STATIC_DIR / "dashboard.js"
DASHBOARD_HTML = STATIC_DIR / "dashboard.html"
DASHBOARD_CSS = STATIC_DIR / "dashboard.css"

JS_HARNESS = r"""
const assert = require("assert").strict;
const fs = require("fs");
const vm = require("vm");

const dashboardJsPath = process.argv[2];
const dashboardSource = fs.readFileSync(dashboardJsPath, "utf8");

class FakeElement {
  constructor(id = "") {
    this.id = id;
    this._textContent = "";
    this._innerHTML = "";
    this.hidden = id === "brief-status";
    this.disabled = false;
    this.value = "";
    this.style = {};
    this.scrollHeight = 0;
    this.attributes = {};
    this.listeners = new Map();
    this.submitBtn = id === "event-form" ? new FakeElement("event-submit") : null;
  }

  get textContent() {
    return this._textContent;
  }

  set textContent(value) {
    this._textContent = String(value ?? "");
    this._innerHTML = "";
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value ?? "");
    this._textContent = "";
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(name, handler) {
    const handlers = this.listeners.get(name) || [];
    handlers.push(handler);
    this.listeners.set(name, handlers);
  }

  dispatch(name, event = {}) {
    const handlers = this.listeners.get(name) || [];
    return Promise.all(handlers.map((handler) => handler(event)));
  }

  querySelector(selector) {
    if (this.id === "event-form" && selector === "button[type='submit']") {
      return this.submitBtn;
    }
    return null;
  }

  querySelectorAll() {
    return [];
  }

  reset() {}

  focus() {}
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function resolveOk(call, payload) {
  call.resolve({
    ok: true,
    status: 200,
    json: async () => payload,
  });
}

function resolveHttpError(call, status = 503) {
  call.resolve({
    ok: false,
    status,
    json: async () => ({}),
  });
}

function rejectNetwork(call, message = "network down") {
  call.reject(new Error(message));
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createHarness(initialLang = "en") {
  const storage = new Map([["steward_lang", initialLang]]);
  const elementsById = new Map();
  const elementsBySelector = new Map();
  const briefCalls = [];
  const callWaiters = [];
  const consoleErrors = [];
  let intervalCallback = null;

  function getById(id) {
    if (!elementsById.has(id)) {
      elementsById.set(id, new FakeElement(id));
    }
    return elementsById.get(id);
  }

  function querySelector(selector) {
    if (!elementsBySelector.has(selector)) {
      elementsBySelector.set(selector, new FakeElement(selector));
    }
    return elementsBySelector.get(selector);
  }

  function notifyCallWaiters() {
    for (let idx = callWaiters.length - 1; idx >= 0; idx -= 1) {
      const waiter = callWaiters[idx];
      if (briefCalls.length >= waiter.count) {
        callWaiters.splice(idx, 1);
        waiter.resolve(briefCalls[waiter.count - 1]);
      }
    }
  }

  function waitForBriefCall(count) {
    if (briefCalls.length >= count) {
      return Promise.resolve(briefCalls[count - 1]);
    }
    return new Promise((resolve) => {
      callWaiters.push({ count, resolve });
    });
  }

  const document = {
    documentElement: { lang: "" },
    hidden: false,
    getElementById: getById,
    querySelector,
    addEventListener() {},
  };

  const sandbox = {
    console: {
      warn() {},
      error(...args) {
        consoleErrors.push(args);
      },
    },
    document,
    window: {
      setTimeout: () => 1,
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    HTMLElement: FakeElement,
    marked: {
      parse: (src) => `<div class="rendered">${src}</div>`,
    },
    setInterval: (fn) => {
      intervalCallback = fn;
      return 1;
    },
    fetch: (path) => {
      if (path === "/api/v1/briefs/settings") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ frequency_hours: 4, content_level: "medium" }),
        });
      }
      if (path === "/api/v1/dashboard/snapshot") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            overview: {},
            connector_health: [],
            pending_confirmations: [],
            open_conflicts: [],
            recent_logs: [],
          }),
        });
      }
      if (path === "/api/v1/briefs/latest") {
        const deferred = createDeferred();
        briefCalls.push(deferred);
        notifyCallWaiters();
        return deferred.promise;
      }
      throw new Error(`Unexpected fetch path: ${path}`);
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(dashboardSource, sandbox, { filename: dashboardJsPath });
  assert.equal(typeof intervalCallback, "function", "Expected 15s refresh interval callback");

  return {
    briefMarkdown: getById("brief-markdown"),
    briefStatus: getById("brief-status"),
    briefViewBtn: getById("brief-view-btn"),
    refreshBtn: getById("refresh-btn"),
    langSwitch: getById("lang-switch"),
    consoleErrors,
    waitForBriefCall,
    triggerAutoRefresh: () => intervalCallback(),
  };
}

async function testDelayedSuccess() {
  const h = createHarness("en");
  const c1 = await h.waitForBriefCall(1);
  assert.match(h.briefMarkdown.innerHTML, /loading-hint/);
  assert.match(h.briefMarkdown.innerHTML, /Generating brief\.\.\./);
  assert.equal(h.briefStatus.hidden, true);

  resolveOk(c1, { markdown: "# First Brief" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# First Brief/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.briefStatus.textContent, "");

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  assert.match(h.briefMarkdown.innerHTML, /# First Brief/);
  assert.doesNotMatch(h.briefMarkdown.innerHTML, /loading-hint/);
  assert.equal(h.briefStatus.hidden, true);

  resolveOk(c2, { markdown: "# Second Brief" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Second Brief/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.consoleErrors.length, 0);
}

async function testFailureAndRecoveryEnglish() {
  const h = createHarness("en");
  const c1 = await h.waitForBriefCall(1);
  resolveOk(c1, { markdown: "# First EN Brief" });
  await settle();

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  rejectNetwork(c2, "transient failure");
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# First EN Brief/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Brief refresh failed; showing last successful brief");

  h.triggerAutoRefresh();
  const c3 = await h.waitForBriefCall(3);
  assert.match(h.briefMarkdown.innerHTML, /# First EN Brief/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Brief refresh failed; showing last successful brief");

  resolveOk(c3, { markdown: "# Recovered EN Brief" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Recovered EN Brief/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.briefStatus.textContent, "");
  assert.equal(h.consoleErrors.length, 0);
}

async function testFailureRecoveryAndLangSwitchChinese() {
  const h = createHarness("zh");
  const c1 = await h.waitForBriefCall(1);
  resolveOk(c1, { markdown: "# 第一份简报" });
  await settle();

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  resolveHttpError(c2, 503);
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# 第一份简报/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "简报刷新失败，当前显示上次成功内容");

  h.langSwitch.value = "en";
  await h.langSwitch.dispatch("change", { target: h.langSwitch });
  const c3 = await h.waitForBriefCall(3);
  assert.match(h.briefMarkdown.innerHTML, /# 第一份简报/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Brief refresh failed; showing last successful brief");

  resolveOk(c3, { markdown: "# Recovered Brief" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Recovered Brief/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.briefStatus.textContent, "");
  assert.equal(h.consoleErrors.length, 0);
}

async function testInitialFailureThenRetry() {
  const h = createHarness("en");
  const c1 = await h.waitForBriefCall(1);
  resolveHttpError(c1, 500);
  await settle();
  assert.equal(h.briefMarkdown.textContent, "Failed to load brief");
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.briefStatus.textContent, "");

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  assert.match(h.briefMarkdown.innerHTML, /loading-hint/);
  assert.equal(h.briefStatus.hidden, true);

  resolveOk(c2, { markdown: "# Loaded After Retry" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Loaded After Retry/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.consoleErrors.length, 0);
}

async function testEmptyResponses() {
  const h = createHarness("en");
  const c1 = await h.waitForBriefCall(1);
  resolveOk(c1, { markdown: "# Initial" });
  await settle();

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  resolveHttpError(c2, 500);
  await settle();
  assert.equal(h.briefStatus.hidden, false);

  h.triggerAutoRefresh();
  const c3 = await h.waitForBriefCall(3);
  resolveOk(c3, { markdown: "" });
  await settle();
  assert.equal(h.briefMarkdown.textContent, "No brief available.");
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.briefStatus.textContent, "");

  h.triggerAutoRefresh();
  const c4 = await h.waitForBriefCall(4);
  rejectNetwork(c4, "offline");
  await settle();
  assert.equal(h.briefMarkdown.textContent, "No brief available.");
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Failed to load brief");

  h.triggerAutoRefresh();
  const c5 = await h.waitForBriefCall(5);
  resolveOk(c5, { markdown: "# Back Again" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Back Again/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.consoleErrors.length, 0);

  const zh = createHarness("zh");
  const z1 = await zh.waitForBriefCall(1);
  resolveOk(z1, {});
  await settle();
  assert.equal(zh.briefMarkdown.textContent, "暂无简报");
  assert.equal(zh.briefStatus.hidden, true);

  zh.triggerAutoRefresh();
  const z2 = await zh.waitForBriefCall(2);
  assert.equal(zh.briefMarkdown.textContent, "暂无简报");
  assert.doesNotMatch(zh.briefMarkdown.innerHTML, /loading-hint/);

  zh.langSwitch.value = "en";
  await zh.langSwitch.dispatch("change", { target: zh.langSwitch });
  assert.equal(zh.briefMarkdown.textContent, "No brief available.");

  resolveOk(z2, { markdown: "" });
  await settle();
  assert.equal(zh.briefMarkdown.textContent, "No brief available.");
  assert.equal(zh.briefStatus.hidden, true);
  assert.equal(zh.consoleErrors.length, 0);
}

async function testOutOfOrderCompletions() {
  const h = createHarness("en");
  const c1 = await h.waitForBriefCall(1);
  resolveOk(c1, { markdown: "# Base Brief" });
  await settle();

  h.triggerAutoRefresh();
  const c2 = await h.waitForBriefCall(2);
  const click3 = h.briefViewBtn.dispatch("click");
  const c3 = await h.waitForBriefCall(3);
  resolveOk(c3, { markdown: "# Newer Brief 3" });
  await settle();
  await click3;
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 3/);
  assert.equal(h.briefStatus.hidden, true);

  resolveOk(c2, { markdown: "# Older Brief 2" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 3/);
  assert.doesNotMatch(h.briefMarkdown.innerHTML, /Older Brief 2/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.refreshBtn.disabled, false);
  assert.equal(h.briefViewBtn.disabled, false);

  h.triggerAutoRefresh();
  const c4 = await h.waitForBriefCall(4);
  const click5 = h.briefViewBtn.dispatch("click");
  const c5 = await h.waitForBriefCall(5);
  resolveOk(c5, { markdown: "# Newer Brief 5" });
  await settle();
  await click5;
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 5/);
  assert.equal(h.briefStatus.hidden, true);

  rejectNetwork(c4, "late failure");
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 5/);
  assert.equal(h.briefStatus.hidden, true);

  h.triggerAutoRefresh();
  const c6 = await h.waitForBriefCall(6);
  const click7 = h.briefViewBtn.dispatch("click");
  const c7 = await h.waitForBriefCall(7);
  rejectNetwork(c7, "latest failure");
  await settle();
  await click7;
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 5/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Brief refresh failed; showing last successful brief");

  resolveOk(c6, { markdown: "# Older Brief 6" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Newer Brief 5/);
  assert.doesNotMatch(h.briefMarkdown.innerHTML, /Older Brief 6/);
  assert.equal(h.briefStatus.hidden, false);
  assert.equal(h.briefStatus.textContent, "Brief refresh failed; showing last successful brief");

  h.triggerAutoRefresh();
  const c8 = await h.waitForBriefCall(8);
  resolveOk(c8, { markdown: "# Recovered Brief 8" });
  await settle();
  assert.match(h.briefMarkdown.innerHTML, /# Recovered Brief 8/);
  assert.equal(h.briefStatus.hidden, true);
  assert.equal(h.consoleErrors.length, 0);
}

let completed = false;
process.on("exit", (code) => {
  if (code === 0 && !completed) {
    console.error("Harness exited before all brief refresh tests completed");
    process.exitCode = 1;
  }
});

async function main() {
  await testDelayedSuccess();
  await testFailureAndRecoveryEnglish();
  await testFailureRecoveryAndLangSwitchChinese();
  await testInitialFailureThenRetry();
  await testEmptyResponses();
  await testOutOfOrderCompletions();
  completed = true;
  console.log("BRIEF_REFRESH_HARNESS_OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
"""


class _ElementCollector(HTMLParser):
    """Collect element attributes and document order for dashboard assertions."""

    def __init__(self) -> None:
        super().__init__()
        self.elements: list[tuple[str, dict[str, str | None]]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Record each opening tag and its attribute mapping."""
        self.elements.append((tag, dict(attrs)))


def test_dashboard_html_has_brief_status_before_markdown() -> None:
    """Ensure the brief stale indicator element exists with expected semantics."""
    parser = _ElementCollector()
    parser.feed(DASHBOARD_HTML.read_text(encoding="utf-8"))

    ids = [attrs.get("id") for _, attrs in parser.elements if attrs.get("id")]
    assert "brief-status" in ids
    assert "brief-markdown" in ids
    assert ids.index("brief-settings-panel") < ids.index("brief-status")
    assert ids.index("brief-status") < ids.index("brief-markdown")

    status_tag, status_attrs = next(
        (tag, attrs) for tag, attrs in parser.elements if attrs.get("id") == "brief-status"
    )
    assert status_tag == "p"
    assert status_attrs.get("role") == "status"
    assert status_attrs.get("aria-live") == "polite"
    assert "hidden" in status_attrs

    css_text = DASHBOARD_CSS.read_text(encoding="utf-8")
    assert ".brief-status" in css_text


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is required for dashboard.js")
def test_dashboard_brief_refresh_behavior(tmp_path: Path) -> None:
    """Verify delayed success, failure, recovery, empty, and out-of-order brief refreshes."""
    node_bin = shutil.which("node")
    assert node_bin is not None
    harness_path = tmp_path / "brief_refresh_harness.cjs"
    harness_path.write_text(JS_HARNESS, encoding="utf-8")

    result = subprocess.run(
        [node_bin, str(harness_path), str(DASHBOARD_JS)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    assert "BRIEF_REFRESH_HARNESS_OK" in result.stdout.splitlines(), result.stdout
