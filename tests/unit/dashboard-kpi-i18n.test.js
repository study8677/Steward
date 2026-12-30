const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../../src/steward/ui/static/dashboard.js"), "utf8");

function createKpiHarness({ initialLang = "en", fetchImpl } = {}) {
  const elements = new Map();
  const storage = new Map([["steward_lang", initialLang]]);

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
    window: { Notification },
    Notification,
    setInterval() {},
    Date: class {
      toLocaleTimeString() {
        return "12:00:00";
      }
    },
    async fetch(url, opts) {
      if (fetchImpl) {
        return fetchImpl(url, opts);
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  vm.runInContext(source, context);
  return {
    element,
    switchLang(lang) {
      element("lang-switch").on_change({ target: { value: lang } });
    },
  };
}

test("does not invent KPI metrics on language switch before any snapshot arrives", async () => {
  let resolveSnapshot;
  const { element, switchLang } = createKpiHarness({
    initialLang: "en",
    fetchImpl: (url) => {
      if (url === "/api/v1/dashboard/snapshot") {
        return new Promise((resolve) => {
          resolveSnapshot = resolve;
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    },
  });
  await new Promise(setImmediate);

  assert.equal(element("kpi-cards").innerHTML, "");
  switchLang("zh");
  assert.equal(element("kpi-cards").innerHTML, "");

  resolveSnapshot({
    ok: true,
    json: async () => ({
      overview: { plans_total: 0, decisions_total: 0, plans_waiting: 0, plans_running: 0, queue_depth: 0 },
    }),
  });
  await new Promise(setImmediate);
  assert.match(element("kpi-cards").innerHTML, /计划总量/);
  assert.match(element("kpi-cards").innerHTML, />0</);
});

test("re-renders existing KPI labels immediately across repeated switches during failed and concurrent refreshes", async () => {
  let mode = "ok";
  let resolveConcurrent;
  const { element, switchLang } = createKpiHarness({
    initialLang: "en",
    fetchImpl: (url) => {
      if (url !== "/api/v1/dashboard/snapshot") {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      if (mode === "fail") {
        return Promise.reject(new Error("network down"));
      }
      if (mode === "hang") {
        return new Promise((resolve) => {
          resolveConcurrent = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          overview: { plans_total: 7, decisions_total: 0, plans_waiting: 2, plans_running: 1, queue_depth: 4 },
        }),
      });
    },
  });
  await new Promise(setImmediate);

  assert.match(element("kpi-cards").innerHTML, /Total Plans/);
  assert.match(element("kpi-cards").innerHTML, />7</);
  assert.match(element("kpi-cards").innerHTML, />0</);

  // Switch during rejected refresh: labels update immediately, numeric values & stale marker preserved
  mode = "fail";
  switchLang("zh");
  assert.match(element("kpi-cards").innerHTML, /计划总量/);
  assert.match(element("kpi-cards").innerHTML, />7</);
  assert.match(element("kpi-cards").innerHTML, />0</);
  await new Promise(setImmediate);
  assert.match(element("last-updated").textContent, /12:00:00/);

  // Switch during concurrent in-flight refresh: labels update immediately in both directions
  mode = "hang";
  const inFlight = element("refresh-btn").on_click();
  await new Promise(setImmediate);
  switchLang("en");
  assert.match(element("kpi-cards").innerHTML, /Total Plans/);
  assert.match(element("kpi-cards").innerHTML, />7</);
  switchLang("zh");
  assert.match(element("kpi-cards").innerHTML, /计划总量/);

  resolveConcurrent({
    ok: true,
    json: async () => ({
      overview: { plans_total: 8, decisions_total: 1, plans_waiting: 2, plans_running: 1, queue_depth: 5 },
    }),
  });
  await inFlight;
  assert.match(element("kpi-cards").innerHTML, /计划总量/);
  assert.match(element("kpi-cards").innerHTML, />8</);
});
