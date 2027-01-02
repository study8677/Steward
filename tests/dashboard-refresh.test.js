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

test("pending labels change in place during a refresh and after failure", async () => {
  const { element, refresh } = await dashboard(null);
  const list = element("pending-list");
  const switchTo = value => element("lang-switch").change({ target: { value } });
  switchTo("zh");
  await new Promise(setImmediate);
  assert.equal(list.innerHTML, undefined);

  await refresh({ pending_confirmations: [
    { plan_id: "A / 1", human_summary: "Keep this summary" },
    { plan_id: "B" },
  ] });
  const html = list.innerHTML;
  assert.match(html, /计划 A \/ 1/);
  assert.match(html, /Keep this summary/);
  const labels = [...html.matchAll(/data-pending-label="([^"]*)"/g)]
    .map(([, pendingLabel]) => ({ dataset: { pendingLabel } }));
  const query = list.querySelectorAll;
  list.querySelectorAll = selector => selector === "[data-pending-label]" ? labels : query(selector);
  let fail;
  const pending = refresh(new Promise((_, reject) => { fail = reject; }));
  await new Promise(setImmediate);
  switchTo("en");
  assert.deepEqual(labels.map(label => label.textContent), ["Plan A / 1", "Plan B"]);
  fail(new Error("offline"));
  await pending;
  switchTo("zh");
  await new Promise(setImmediate);
  assert.deepEqual(labels.map(label => label.textContent), ["计划 A / 1", "计划 B"]);
  assert.equal(element("pending-badge").textContent, "2");
  assert.equal(list.innerHTML, html);
});

test("a loaded empty pending list switches language offline", async () => {
  const { element, refresh } = await dashboard({ pending_confirmations: [] });
  const list = element("pending-list");
  assert.match(list.innerHTML, /No pending plans/);
  await refresh(null);
  const empty = { dataset: { pendingLabel: "" } };
  list.querySelectorAll = selector => selector === "[data-pending-label]" ? [empty] : [];
  element("lang-switch").change({ target: { value: "zh" } });
  await new Promise(setImmediate);
  assert.equal(empty.textContent, "暂无待确认计划");
  assert.match(list.innerHTML, /data-pending-label=""/);
  element("lang-switch").change({ target: { value: "en" } });
  assert.equal(empty.textContent, "No pending plans.");
  assert.equal(element("pending-badge").textContent, "0");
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
