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
  let ingestResponse;
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en", setItem() {} },
    window: { Notification, setTimeout() {} }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      if (url === "/api/v1/events/ingest-nl") return ingestResponse;
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications,
    language(value) { element("lang-switch").change({ target: { value } }); },
    submit(response) {
      ingestResponse = response;
      element("event-input").value = "Test task";
      element("event-input").style = {};
      element("event-form").reset = () => { element("event-input").value = ""; };
      return element("event-form").submit({ preventDefault() {} });
    },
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

for (const [initialLanguage, targetLanguage, pending, ready] of [
  ["en", "zh", "提交中...", "发送"],
  ["zh", "en", "Submitting...", "Send"],
]) {
  for (const outcome of ["success", "http-error", "network-error"]) {
    test(`submission uses current language after ${initialLanguage} to ${targetLanguage}: ${outcome}`, async () => {
      const ui = await dashboard(initial);
      ui.language(initialLanguage);
      let resolve, reject;
      const response = new Promise((yes, no) => { resolve = yes; reject = no; });
      const submission = ui.submit(response);
      const button = ui.element("button[type='submit']");
      assert.equal(button.disabled, true);
      ui.language(targetLanguage);
      assert.equal(button.textContent, pending);
      assert.equal(button.disabled, true);
      ui.language(initialLanguage);
      ui.language(targetLanguage);
      assert.equal(button.textContent, pending);
      if (outcome === "network-error") reject(new Error("offline"));
      else resolve({ ok: outcome === "success", json: async () => ({ plan_id: "new" }) });
      await submission;
      assert.equal(button.textContent, ready);
      assert.equal(button.disabled, false);
      assert.equal(ui.element("event-input").value, outcome === "success" ? "" : "Test task");
    });
  }
}

test("submission restores the normal label without a language switch", async () => {
  const ui = await dashboard(initial);
  await ui.submit(Promise.resolve({ ok: true, json: async () => ({ plan_id: "new" }) }));
  assert.equal(ui.element("button[type='submit']").textContent, "Send");
  assert.equal(ui.element("button[type='submit']").disabled, false);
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
