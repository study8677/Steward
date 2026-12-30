const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../../src/steward/ui/static/dashboard.js"), "utf8");

function createDashboardHarness({ initialLang = "en", fetchImpl } = {}) {
  const elements = new Map();
  const storage = new Map([["steward_lang", initialLang]]);
  const timers = [];
  const fetchCalls = [];

  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        disabled: false,
        style: {},
        addEventListener(event, handler) {
          this[`on_${event}`] = handler;
        },
        setAttribute() {},
        reset() {
          this.value = "";
        },
        querySelector: () => element(`${id}:child`),
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }

  class Notification {
    static permission = "granted";
  }

  const context = vm.createContext({
    document: {
      documentElement: { lang: initialLang },
      getElementById: element,
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    window: {
      Notification,
      setTimeout(fn, delay) {
        timers.push({ fn, delay });
        return timers.length;
      },
    },
    Notification,
    setInterval() {},
    Date,
    async fetch(url, opts) {
      fetchCalls.push({ url, opts });
      if (fetchImpl) {
        return fetchImpl(url, opts);
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  vm.runInContext(source, context);
  return {
    element,
    timers,
    fetchCalls,
    switchLang(lang) {
      element("lang-switch").on_change({ target: { value: lang } });
    },
  };
}

test("task submission waiting and loading statuses translate across repeated language switches", async () => {
  let resolvePost;
  const { element, fetchCalls, switchLang } = createDashboardHarness({
    initialLang: "en",
    fetchImpl: (url) => {
      if (url === "/api/v1/events/ingest-nl") {
        return new Promise((resolve) => {
          resolvePost = resolve;
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    },
  });
  await new Promise(setImmediate);

  assert.equal(element("event-result").textContent, "Waiting for input...");
  switchLang("zh");
  assert.equal(element("event-result").textContent, "等待输入");
  switchLang("en");
  assert.equal(element("event-result").textContent, "Waiting for input...");

  element("event-input").value = "Schedule review tomorrow";
  const pendingSubmit = element("event-form").on_submit({ preventDefault() {} });
  assert.equal(element("event-result").textContent, "Loading...");

  const callsDuringPending = fetchCalls.length;
  switchLang("zh");
  assert.equal(element("event-result").textContent, "加载中...");
  assert.equal(element("event-input").value, "Schedule review tomorrow");
  assert.equal(fetchCalls.length, callsDuringPending);

  switchLang("en");
  assert.equal(element("event-result").textContent, "Loading...");

  resolvePost({ ok: true, json: async () => ({ plan_id: "plan-42" }) });
  await pendingSubmit;
});

test("task submission success preserves plan ID and failure translates in both directions", async () => {
  let mode = "ok";
  const { element, timers, fetchCalls, switchLang } = createDashboardHarness({
    initialLang: "zh",
    fetchImpl: async (url) => {
      if (url === "/api/v1/events/ingest-nl") {
        if (mode === "fail") {
          return { ok: false, status: 500, json: async () => ({}) };
        }
        return { ok: true, json: async () => ({ plan_id: "plan-99" }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  await new Promise(setImmediate);

  element("event-input").value = "Send summary";
  await element("event-form").on_submit({ preventDefault() {} });
  assert.match(element("event-result").textContent, /plan-99/);

  const callsBeforeSwitch = fetchCalls.length;
  switchLang("en");
  assert.equal(element("event-result").textContent, "Action triggered, plan: plan-99");
  switchLang("zh");
  assert.match(element("event-result").textContent, /plan-99/);
  assert.equal(fetchCalls.length, callsBeforeSwitch);

  mode = "fail";
  element("event-input").value = "Retry action";
  await element("event-form").on_submit({ preventDefault() {} });
  assert.equal(element("event-result").textContent, "提交事件失败");

  switchLang("en");
  assert.equal(element("event-result").textContent, "Error submitting event.");
  assert.equal(element("event-input").value, "Retry action");

  // Reset timer returns to localized waiting message
  timers[timers.length - 1].fn();
  assert.equal(element("event-result").textContent, "Waiting for input...");
});
