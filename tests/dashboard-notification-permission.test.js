const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");

function dashboard(permission, requestPermission) {
  const listeners = new Map();
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      textContent: "", addEventListener() {}, setAttribute() {},
      querySelector: element, querySelectorAll: () => [],
    });
    return elements.get(id);
  }
  const Notification = permission === undefined ? undefined : { permission, requestPermission };
  const window = Notification ? { Notification } : {};
  const document = {
    documentElement: {}, getElementById: element, querySelector: element,
    addEventListener(name, handler, options) {
      if (!options?.passive) return;
      const entries = listeners.get(name) || [];
      entries.push(handler);
      listeners.set(name, entries);
    },
  };
  vm.runInNewContext(source, {
    document, window, Notification, localStorage: { getItem: () => "en" },
    setInterval() {}, async fetch() { return { ok: true, json: () => ({}) }; },
  });
  return {
    Notification,
    intent(name) {
      const handlers = listeners.get(name) || [];
      listeners.delete(name);
      return Promise.all(handlers.map(handler => handler()));
    },
  };
}

test("ordinary interactions share one pending request", async () => {
  let calls = 0;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const page = dashboard("default", () => { calls++; return pending; });
  const click = page.intent("click");
  const key = page.intent("keydown");
  const touch = page.intent("touchstart");
  const pendingCalls = calls;
  finish("denied");
  await Promise.all([click, key, touch]);
  assert.equal(pendingCalls, 1);
  assert.equal(calls, 1);
});

test("a failed request is never retried on another interaction", async () => {
  let calls = 0;
  const page = dashboard("default", async () => { calls++; throw Error("offline"); });
  await page.intent("click");
  await page.intent("keydown");
  assert.equal(calls, 1);
});

test("permission changes before the first interaction do not trigger a request", async () => {
  let calls = 0;
  const page = dashboard("default", () => { calls++; });
  page.Notification.permission = "denied";
  await page.intent("touchstart");
  assert.equal(calls, 0);
});

test("unavailable or already decided permissions do not request", async () => {
  let calls = 0;
  for (const permission of [undefined, "granted", "denied"]) {
    const page = dashboard(permission, () => { calls++; });
    await page.intent("click");
  }
  assert.equal(calls, 0);
});
