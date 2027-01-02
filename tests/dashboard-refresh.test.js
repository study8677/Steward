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

async function dashboard(snapshot, planRequest) {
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
  const buttons = new Map();
  const pending = element("pending-list");
  Object.defineProperty(pending, "innerHTML", {
    get() { return this.html; },
    set(html) {
      this.html = html;
      buttons.clear();
      for (const [, planId] of html.matchAll(/data-plan-id="([^"]+)"/g)) {
        const card = { dataset: { planId } };
        for (const action of ["confirm", "reject"]) {
          buttons.set(`${decodeURIComponent(planId)}:${action}`, {
            dataset: { action }, closest: () => card, disabled: false,
            addEventListener(event, handler) { this[event] = handler; },
          });
        }
      }
    },
  });
  pending.querySelectorAll = () => [...buttons.values()];
  const notifications = [];
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { notifications.push(body); }
  }
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en" },
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  if (planRequest) {
    const fetch = context.fetch;
    context.fetch = url => url.startsWith("/api/v1/plans/") ? planRequest(url) : fetch(url);
  }
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications,
    async refresh(value) {
      snapshot = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
    buttons,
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

test("plan progress follows the ID through reordering and clears on success", async () => {
  const one = { plan_id: "one / 1" };
  const two = { plan_id: "two" };
  let finish;
  const { buttons, refresh } = await dashboard(
    { pending_confirmations: [one, two] },
    () => new Promise(resolve => { finish = resolve; }),
  );
  const action = buttons.get("one / 1:confirm").click();
  assert.equal(buttons.get("one / 1:reject").disabled, true);
  await refresh({ pending_confirmations: [two, one] });
  assert.equal(buttons.get("one / 1:confirm").textContent, "Loading...");
  assert.equal(buttons.get("one / 1:confirm").disabled, true);
  assert.equal(buttons.get("one / 1:reject").disabled, true);
  assert.equal(buttons.get("two:confirm").disabled, false);
  finish({ ok: true });
  await action;
  assert.equal(buttons.get("one / 1:confirm").disabled, false);
  assert.equal(buttons.get("one / 1:confirm").textContent, "Confirm");
});

test("failed actions restore current controls without recreating removed plans", async () => {
  let finish;
  const { buttons, refresh, element } = await dashboard(
    initial, () => new Promise(resolve => { finish = resolve; }),
  );
  for (const removed of [false, true]) {
    const action = buttons.get("one:reject").click();
    await refresh(removed ? { pending_confirmations: [] } : initial);
    if (!removed) assert.equal(buttons.get("one:reject").textContent, "Loading...");
    finish({ ok: false });
    await action;
    assert.equal(element("event-result").textContent, "Failed to update plan");
    if (removed) {
      assert.equal(buttons.size, 0);
      await refresh(initial);
    }
    assert.equal(buttons.get("one:reject").disabled, false);
    assert.equal(buttons.get("one:reject").textContent, "Reject");
  }
});
