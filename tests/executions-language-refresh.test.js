const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeItem(lang) {
  return {
    plan_id: "plan-1",
    dispatch_id: "disp-1",
    dispatch_status: "succeeded",
    dispatch_status_label: lang === "zh" ? "已完成" : "Succeeded",
    intent: "create_calendar_event",
    intent_label: lang === "zh" ? "创建日程" : "Create calendar event",
    trigger_reason_label: lang === "zh" ? "手动" : "Manual",
    succeeded_steps: 1,
    total_steps: 1,
    attempts: [],
  };
}

function setupHarness(initialLang = "en") {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "",
        innerHTML: "",
        value: "",
        disabled: false,
        classList: {
          add() {},
          remove() {},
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

  const pendingRequests = [];
  const storage = new Map([["steward_lang", initialLang]]);
  let pollCallback = null;

  const context = vm.createContext({
    document: {
      hidden: false,
      documentElement: {},
      getElementById: element,
      querySelector: element,
      addEventListener() {},
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
    setInterval(fn) {
      pollCallback = fn;
      return 1;
    },
    clearInterval() {},
    encodeURIComponent,
    Date,
    async fetch(url) {
      const def = deferred();
      const lang = new URL(`http://localhost${url}`).searchParams.get("lang");
      pendingRequests.push({ url, lang, def });
      const items = await def.promise;
      return { ok: true, json: async () => ({ items }) };
    },
  });

  vm.runInContext(source, context);
  return { element, pendingRequests, triggerPoll: () => pollCallback && pollCallback() };
}

test("switching en -> zh during in-flight refresh keeps zh labels when en resolves last", async () => {
  const { element, pendingRequests } = setupHarness("en");
  assert.equal(pendingRequests.length, 1);
  assert.equal(pendingRequests[0].lang, "en");
  assert.equal(element("refresh-btn").disabled, true);

  element("lang-switch").change({ target: { value: "zh" } });
  assert.equal(pendingRequests.length, 2);
  assert.equal(pendingRequests[1].lang, "zh");

  // Newer zh response resolves first.
  pendingRequests[1].def.resolve([makeItem("zh")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /创建日程/);
  assert.equal(element("refresh-btn").disabled, false);

  // Stale en response resolves second and must not overwrite zh labels.
  pendingRequests[0].def.resolve([makeItem("en")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /创建日程/);
  assert.doesNotMatch(element("execution-list").innerHTML, /Create calendar event/);
});

test("switching zh -> en during in-flight refresh keeps en labels when zh resolves last", async () => {
  const { element, pendingRequests } = setupHarness("zh");
  assert.equal(pendingRequests.length, 1);
  assert.equal(pendingRequests[0].lang, "zh");

  element("lang-switch").change({ target: { value: "en" } });
  assert.equal(pendingRequests.length, 2);
  assert.equal(pendingRequests[1].lang, "en");

  pendingRequests[1].def.resolve([makeItem("en")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /Create calendar event/);

  pendingRequests[0].def.resolve([makeItem("zh")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /Create calendar event/);
  assert.doesNotMatch(element("execution-list").innerHTML, /创建日程/);
});

test("rapid consecutive language switches render only the final selected language", async () => {
  const { element, pendingRequests } = setupHarness("en");
  element("lang-switch").change({ target: { value: "zh" } });
  element("lang-switch").change({ target: { value: "en" } });
  assert.equal(pendingRequests.length, 3);
  assert.deepEqual(
    pendingRequests.map((r) => r.lang),
    ["en", "zh", "en"]
  );

  // Resolve out of order: #2 (zh), #3 (en), #1 (en).
  pendingRequests[1].def.resolve([makeItem("zh")]);
  await new Promise(setImmediate);
  assert.doesNotMatch(element("execution-list").innerHTML, /创建日程/);
  assert.equal(element("refresh-btn").disabled, true);

  pendingRequests[2].def.resolve([makeItem("en")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /Create calendar event/);
  assert.equal(element("refresh-btn").disabled, false);

  pendingRequests[0].def.resolve([makeItem("zh")]);
  await new Promise(setImmediate);
  assert.match(element("execution-list").innerHTML, /Create calendar event/);
});

test("unchanged language skips duplicate polling and manual refresh while in flight", async () => {
  const { element, pendingRequests, triggerPoll } = setupHarness("en");
  assert.equal(pendingRequests.length, 1);
  assert.equal(element("refresh-btn").disabled, true);

  triggerPoll();
  element("refresh-btn").click();
  assert.equal(pendingRequests.length, 1);

  pendingRequests[0].def.resolve([makeItem("en")]);
  await new Promise(setImmediate);
  assert.equal(element("refresh-btn").disabled, false);

  element("refresh-btn").click();
  assert.equal(pendingRequests.length, 2);
});
