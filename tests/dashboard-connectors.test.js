const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");
const healthy = { name: "mail <test>", healthy: true, code: "READY" };
const unhealthy = { name: "calendar & test", healthy: false, code: "TIMEOUT" };
const snapshot = {
  connector_health: [healthy, unhealthy],
  pending_confirmations: [{ plan_id: "one" }],
  open_conflicts: [],
};
const tick = () => new Promise(setImmediate);
const success = (data) => ({ ok: true, json: () => data });
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function dashboard(initial) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      textContent: "", innerHTML: "", addEventListener(event, handler) { this[event] = handler; },
      setAttribute() {}, querySelector: element, querySelectorAll: () => [],
    });
    return elements.get(id);
  }
  const notifications = [];
  const calls = [];
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { notifications.push(body); }
  }
  let next = initial;
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en", setItem() {} },
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      calls.push(url);
      if (url !== "/api/v1/dashboard/snapshot") return success({});
      return next;
    },
  });
  vm.runInContext(source, context);
  return {
    element, calls, notifications,
    switchLang(lang) { element("lang-switch").change({ target: { value: lang } }); },
    refresh(response) { next = response; time = "12:01"; return element("refresh-btn").click(); },
    setNext(response) { next = response; },
    html() { return element("connector-health").innerHTML; },
  };
}

test("no connector data is invented before the initial snapshot succeeds", async () => {
  const initial = deferred();
  const d = dashboard(initial.promise);
  await tick();
  const before = d.html();
  const count = d.calls.length;
  d.switchLang("zh");
  assert.equal(d.html(), before);
  assert.equal(d.calls.length, count);
  initial.resolve(success(snapshot));
  await tick();
  assert.match(d.html(), /正常/);
  assert.match(d.html(), /异常/);
  assert.deepEqual(d.notifications, []);
});

test("existing connector labels update in both directions during a pending refresh", async () => {
  const d = dashboard(success(snapshot));
  await tick();
  assert.match(d.html(), /OK/);
  assert.match(d.html(), /ERR/);
  const pending = deferred();
  const refresh = d.refresh(pending.promise);
  await tick();
  const count = d.calls.length;
  d.switchLang("zh");
  assert.match(d.html(), /正常/);
  assert.match(d.html(), /异常/);
  assert.match(d.html(), /mail &lt;test&gt;/);
  assert.match(d.html(), /calendar &amp; test/);
  assert.match(d.html(), /READY/);
  assert.match(d.html(), /TIMEOUT/);
  assert.match(d.html(), /health-ok/);
  assert.match(d.html(), /health-bad/);
  d.switchLang("en");
  assert.match(d.html(), /OK/);
  assert.match(d.html(), /ERR/);
  assert.equal(d.calls.length, count);
  assert.match(d.element("last-updated").textContent, /12:00/);
  assert.deepEqual(d.notifications, []);
  pending.resolve({ ok: false, status: 503 });
  await refresh;
  assert.match(d.element("last-updated").textContent, /12:00.*Refresh failed/);
  const started = d.calls.length;
  d.setNext({ ok: false, status: 503 });
  d.switchLang("zh");
  assert.match(d.html(), /正常/);
  assert.match(d.html(), /异常/);
  await tick();
  assert.equal(d.calls.slice(started).filter(u => u === "/api/v1/dashboard/snapshot").length, 1);
  assert.match(d.element("last-updated").textContent, /12:00/);
  assert.deepEqual(d.notifications, []);
  await d.refresh(success({ ...snapshot, pending_confirmations: [{ plan_id: "one" }, { plan_id: "two" }] }));
  assert.deepEqual(d.notifications, ["新增 1 个待确认计划"]);
  assert.match(d.element("last-updated").textContent, /12:01/);
});

test("genuinely empty snapshots retain an immediately translated empty state", async () => {
  const d = dashboard(success({ ...snapshot, connector_health: [] }));
  await tick();
  assert.match(d.html(), /No connector status/);
  const pending = deferred();
  const refresh = d.refresh(pending.promise);
  await tick();
  const count = d.calls.length;
  d.switchLang("zh");
  assert.match(d.html(), /暂无连接器状态/);
  d.switchLang("en");
  assert.match(d.html(), /No connector status/);
  assert.equal(d.calls.length, count);
  pending.resolve(success({ ...snapshot, connector_health: [unhealthy] }));
  await refresh;
  assert.match(d.html(), /ERR/);
  assert.doesNotMatch(d.html(), /No connector status/);
});
