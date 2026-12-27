const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeItems(count) {
  return Array.from({ length: count }, (_, idx) => ({
    plan_id: `plan-${idx + 1}`,
    dispatch_id: `disp-${idx + 1}`,
    dispatch_status: "succeeded",
    intent: "create_calendar_event",
    succeeded_steps: 1,
    total_steps: 1,
    attempts: [],
  }));
}

function setupHarness(lang) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        textContent: "",
        innerHTML: "",
        value: "",
        disabled: false,
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        addEventListener(event, handler) {
          this[event] = handler;
        },
        setAttribute() {},
        querySelector: element,
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }

  const queue = [];
  const context = vm.createContext({
    document: {
      hidden: false,
      documentElement: {},
      getElementById: element,
      querySelector: element,
      addEventListener() {},
    },
    localStorage: {
      getItem: () => lang,
      setItem() {},
    },
    setInterval() {
      return 1;
    },
    clearInterval() {},
    encodeURIComponent,
    Date,
    async fetch() {
      const def = deferred();
      queue.push(def);
      const next = await def.promise;
      if (typeof next === "number") return { ok: false, status: next, json: async () => ({}) };
      return { ok: true, json: async () => ({ items: next }) };
    },
  });

  vm.runInContext(source, context);
  return {
    element,
    async resolveNext(payload) {
      const def = queue.shift();
      assert.ok(def, "expected an in-flight fetch");
      def.resolve(payload);
      await new Promise((r) => setTimeout(r, 10));
      await new Promise(setImmediate);
    },
    clickRefresh() {
      element("refresh-btn").click();
    },
  };
}

for (const [lang, emptyMsg, failPrefix] of [
  ["en", "No execution records.", "Failed to load executions (HTTP 503)"],
  ["zh", "暂无执行记录", "加载执行记录失败 (HTTP 503)"],
]) {
  test(`clears stale HTTP 503 error when an empty refresh succeeds (${lang})`, async () => {
    const h = setupHarness(lang);
    const { element } = h;

    // 1. Initial 3 executions loaded
    await h.resolveNext(makeItems(3));
    assert.equal(element("list-count").textContent, "3");
    assert.equal(element("metric-total-value").textContent, "3");
    assert.equal(element("metric-succeeded-value").textContent, "3");
    assert.equal(element("empty-text").classList.contains("hidden"), true);

    // 2. Refresh fails with HTTP 503 -> count and metrics both become 0; failure message shown
    h.clickRefresh();
    await h.resolveNext(503);
    assert.equal(element("list-count").textContent, "0");
    assert.equal(element("metric-total-value").textContent, "0");
    assert.equal(element("metric-succeeded-value").textContent, "0");
    assert.equal(element("execution-list").innerHTML, "");
    assert.equal(element("empty-text").classList.contains("hidden"), false);
    assert.equal(element("empty-text").textContent, failPrefix);

    // 3. Recovery with empty list -> stale HTTP 503 error replaced with normal empty text
    h.clickRefresh();
    await h.resolveNext([]);
    assert.equal(element("list-count").textContent, "0");
    assert.equal(element("metric-total-value").textContent, "0");
    assert.equal(element("empty-text").classList.contains("hidden"), false);
    assert.equal(element("empty-text").textContent, emptyMsg);

    // 4. Subsequent non-empty list hides empty state and renders cards
    h.clickRefresh();
    await h.resolveNext(makeItems(1));
    assert.equal(element("list-count").textContent, "1");
    assert.equal(element("metric-total-value").textContent, "1");
    assert.equal(element("empty-text").classList.contains("hidden"), true);
  });
}
