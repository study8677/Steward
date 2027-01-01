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
  const timers = [];
  let clock = 0;
  const ingestResolvers = [];
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", addEventListener(event, handler) { this[event] = handler; },
        style: {}, value: "", setAttribute() {}, querySelector: element, querySelectorAll: () => [], reset() {},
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
    localStorage: { getItem: () => "en" },
    window: {
      Notification,
      setTimeout(callback, delay) {
        timers.push({ callback, due: clock + delay });
      },
    }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      if (url === "/api/v1/events/ingest-nl") {
        return new Promise((resolve) => ingestResolvers.push(resolve));
      }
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
    submit() {
      return element("event-form").submit({ preventDefault() {} });
    },
    resolveIngest(response = { ok: true, json: () => ({ plan_id: "new" }) }) {
      const resolve = ingestResolvers.shift();
      if (!resolve) throw new Error("no pending ingest request");
      resolve(response);
    },
    advance(ms) {
      clock += ms;
      for (let i = timers.length - 1; i >= 0; i -= 1) {
        if (timers[i].due <= clock) {
          const [{ callback }] = timers.splice(i, 1);
          callback();
        }
      }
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

test("an older submission timer cannot clear a newer status", async () => {
  const { element, submit, resolveIngest, advance } = await dashboard(initial);
  const input = element("event-input");
  const result = element("event-result");

  input.value = "first";
  const first = submit();
  await new Promise(setImmediate);
  resolveIngest({ ok: true, json: () => ({ plan_id: "one" }) });
  await first;
  assert.match(result.textContent, /one/);

  advance(2999);
  input.value = "second";
  const second = submit();
  await new Promise(setImmediate);
  assert.match(result.textContent, /loading/i);

  advance(1);
  assert.match(result.textContent, /loading/i);
  resolveIngest({ ok: false, status: 500 });
  await second;
  assert.match(result.textContent, /error|failed/i);

  advance(2999);
  assert.match(result.textContent, /error|failed/i);
  advance(1);
  assert.match(result.textContent, /waiting/i);
});

for (const [outcome, response, expected] of [
  ["success", { ok: true, json: () => ({ plan_id: "two" }) }, /two/],
  ["failure", { ok: false, status: 500 }, /error|failed/i],
]) {
  test(`an older timer preserves a newer ${outcome} until its own deadline`, async () => {
    const { element, submit, resolveIngest, advance } = await dashboard(initial);
    const input = element("event-input");
    const result = element("event-result");

    input.value = "first";
    const first = submit();
    await new Promise(setImmediate);
    resolveIngest();
    await first;

    advance(1000);
    input.value = "second";
    const second = submit();
    await new Promise(setImmediate);
    resolveIngest(response);
    await second;
    assert.match(result.textContent, expected);

    advance(2000); // The first submission's reset fires.
    assert.match(result.textContent, expected);
    advance(999);
    assert.match(result.textContent, expected);
    advance(1);
    assert.match(result.textContent, /waiting/i);
  });
}

test("a single submission resets after three seconds", async () => {
  const { element, submit, resolveIngest, advance } = await dashboard(initial);
  const result = element("event-result");
  element("event-input").value = "only";
  const request = submit();
  await new Promise(setImmediate);
  resolveIngest({ ok: true, json: () => ({ plan_id: "single" }) });
  await request;

  advance(2999);
  assert.match(result.textContent, /single/);
  advance(1);
  assert.match(result.textContent, /waiting/i);
});
