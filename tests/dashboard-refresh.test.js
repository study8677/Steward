const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");
const initial = {
  pending_confirmations: [{ plan_id: "one" }],
  open_conflicts: [{ conflict_id: "old" }],
};

async function dashboard(snapshot, settings) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", addEventListener(event, handler) { this[event] = handler; },
        setAttribute() {}, querySelector: element, querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }
  const notifications = [];
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { notifications.push(body); }
  }
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en", setItem() {} },
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url, options) {
      if (settings && url === "/api/v1/briefs/settings") return settings(options?.method || "GET");
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications,
    async refresh(value) {
      snapshot = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
  };
}

test("failed refresh keeps the snapshot, timestamp and notification baseline", async () => {
  const { element, notifications, refresh } = await dashboard(initial);
  const updated = element("last-updated");
  const pending = element("pending-list").innerHTML;
  assert.match(pending, /Plan one/);
  await refresh(null);
  assert.equal(element("pending-list").innerHTML, pending);
  assert.equal(element("conflict-badge").textContent, "1");
  assert.match(updated.textContent, /12:00/);
  assert.match(updated.textContent, /failed/i);
  await element("brief-view-btn").click();
  assert.match(updated.textContent, /12:00/);
  await refresh(initial);
  assert.equal(updated.textContent, "Last updated: 12:01");
  assert.deepEqual(notifications, []);

  await refresh(new Error("offline"));
  await refresh({ ...initial, pending_confirmations: [...initial.pending_confirmations, { plan_id: "two" }] });
  assert.deepEqual(notifications, ["1 new plans waiting"]);
});

test("only successful snapshots establish or clear the baseline", async () => {
  const { element, notifications, refresh } = await dashboard(null);
  assert.match(element("last-updated").textContent, /--/);
  await refresh(initial);
  assert.deepEqual(notifications, []);
  await refresh({ pending_confirmations: [], open_conflicts: [] });
  assert.equal(element("pending-badge").textContent, "0");
  assert.equal(element("conflict-badge").textContent, "0");
  await refresh(initial);
  assert.deepEqual(notifications, ["1 new plans waiting", "1 new conflicts detected"]);
});

for (const ok of [true, false]) {
  test(`brief settings status follows the language before and after a ${ok ? "successful" : "failed"} save`, async () => {
    const requests = [];
    let finishSave;
    const save = new Promise((resolve) => { finishSave = resolve; });
    const { element } = await dashboard(initial, (method) => {
      requests.push(method);
      return method === "PUT" ? save : { ok: true, json: () => ({}) };
    });
    const status = element("brief-settings-status");
    const frequency = element("brief-frequency-hours");
    const level = element("brief-content-level");
    const button = element("brief-settings-save-btn");
    async function switchTo(value, expected) {
      element("lang-switch").change({ target: { value } });
      await new Promise(setImmediate);
      assert.equal(status.textContent, expected);
    }

    frequency.value = "8";
    level.value = "rich";
    await switchTo("zh", "等待设置");
    await switchTo("en", "Waiting for settings");
    assert.equal(frequency.value, "8");
    assert.equal(level.value, "rich");
    const pending = button.click();
    await switchTo("zh", "加载中...");
    await switchTo("en", "Loading...");
    await switchTo("zh", "加载中...");
    assert.equal(button.disabled, true);
    finishSave({ ok, json: () => ({}) });
    await pending;
    assert.equal(button.disabled, false);
    const result = ok ? "简报设置已更新" : "简报设置更新失败";
    assert.equal(status.textContent, result);
    await switchTo("en", ok ? "Brief settings updated" : "Failed to update brief settings");
    await switchTo("zh", result);
    assert.deepEqual(requests, ["GET", "PUT"]);
  });
}
