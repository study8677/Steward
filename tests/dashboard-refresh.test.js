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

async function dashboard(snapshot, storage = { getItem: () => "en", setItem() {} }) {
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
  let snapshotFetches = 0;
  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: element,
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: storage,
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      snapshotFetches += 1;
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications,
    getSnapshotFetches: () => snapshotFetches,
    async refresh(value) {
      snapshot = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
    async changeLang(value) {
      const langEl = element("lang-switch");
      langEl.value = value;
      langEl.change({ target: langEl });
      await new Promise(setImmediate);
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

test("language init falls back to default on storage read error or unsupported value", async () => {
  const throwingStorage = {
    getItem() { throw new Error("SecurityError: storage disabled"); },
    setItem() {},
  };
  const onReadErr = await dashboard(initial, throwingStorage);
  assert.equal(onReadErr.element("lang-switch").value, "zh");
  assert.match(onReadErr.element("pending-list").innerHTML, /计划 one/);

  for (const bad of ["fr", "", "__proto__", "constructor", null]) {
    const unsupportedStorage = { getItem: () => bad, setItem() {} };
    const dash = await dashboard(initial, unsupportedStorage);
    assert.equal(dash.element("lang-switch").value, "zh");
    assert.match(dash.element("pending-list").innerHTML, /计划 one/);
  }
});

test("language switch still applies and refreshes when storage write fails", async () => {
  const writeFailStorage = {
    getItem: () => "zh",
    setItem() { throw new Error("QuotaExceededError"); },
  };
  const dash = await dashboard(initial, writeFailStorage);
  assert.equal(dash.element("lang-switch").value, "zh");
  const fetchesBefore = dash.getSnapshotFetches();

  await dash.changeLang("en");
  assert.equal(dash.element("lang-switch").value, "en");
  assert.equal(dash.getSnapshotFetches(), fetchesBefore + 1);
  assert.match(dash.element("pending-list").innerHTML, /Plan one/);

  await dash.changeLang("fr");
  assert.equal(dash.element("lang-switch").value, "en");
  assert.equal(dash.getSnapshotFetches(), fetchesBefore + 1);
});

test("supported language preference persists across reloads when storage works", async () => {
  const backing = new Map();
  const storage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, val) => { backing.set(key, String(val)); },
  };
  const first = await dashboard(initial, storage);
  assert.equal(first.element("lang-switch").value, "zh");
  await first.changeLang("en");
  assert.equal(backing.get("steward_lang"), "en");

  const reloaded = await dashboard(initial, storage);
  assert.equal(reloaded.element("lang-switch").value, "en");
  assert.match(reloaded.element("pending-list").innerHTML, /Plan one/);
});
