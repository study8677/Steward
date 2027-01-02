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

async function dashboard(snapshot) {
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
  const requests = [];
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
    async fetch(url) {
      requests.push(url);
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications, requests,
    switchLanguage(value) {
      element("lang-switch").change({ target: { value } });
    },
    async refresh(value) {
      snapshot = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
  };
}

test("conflict labels switch immediately during a pending or failed refresh", async () => {
  const snapshot = { open_conflicts: [{
    conflict_id: "c1", conflict_type: "schedule", resolution: "keep <A>",
    plan_a_id: "p1", plan_b_id: "p2",
  }] };
  const { element, notifications, refresh, switchLanguage, requests } = await dashboard(snapshot);
  const list = element("conflict-list");
  const english = list.innerHTML;
  assert.match(english, /Action: keep &lt;A&gt;/);
  let reject;
  const pending = refresh(new Promise((_, fail) => { reject = fail; }));
  await new Promise(setImmediate);
  const requestCount = requests.length;
  switchLanguage("zh");
  assert.equal(requests.length, requestCount);
  assert.match(list.innerHTML, /建议动作: keep &lt;A&gt;/);
  assert.match(list.innerHTML, /c1 .*schedule/);
  assert.match(list.innerHTML, /p1 vs p2/);
  assert.equal(element("conflict-badge").textContent, "1");
  reject(new Error("offline"));
  await pending;
  assert.match(list.innerHTML, /建议动作/);
  await refresh(null);
  switchLanguage("en");
  assert.equal(list.innerHTML, english);
  await new Promise(setImmediate);
  await refresh(snapshot);
  assert.deepEqual(notifications, []);
});

test("only a loaded empty conflict list gets an empty-state translation", async () => {
  const { element, refresh, switchLanguage } = await dashboard(null);
  const list = element("conflict-list");
  switchLanguage("zh");
  await new Promise(setImmediate);
  assert.equal(list.innerHTML, undefined);
  await refresh(initial);
  await refresh({ open_conflicts: [] });
  assert.match(list.innerHTML, /当前无开放冲突/);
  await refresh(null);
  switchLanguage("en");
  assert.match(list.innerHTML, /No open conflicts/);
  await new Promise(setImmediate);
  switchLanguage("zh");
  assert.match(list.innerHTML, /当前无开放冲突/);
  assert.equal(element("conflict-badge").textContent, "0");
});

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
