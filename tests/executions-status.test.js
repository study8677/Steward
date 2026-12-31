const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

const items = [
  { dispatch_id: "a", dispatch_status: "queued" },
  { dispatch_id: "b", dispatch_status: "retrying" },
  { dispatch_id: "c", dispatch_status: "waiting" },
  { dispatch_id: "d", dispatch_status: "running" },
  { dispatch_id: "e", dispatch_status: "succeeded" },
  { dispatch_id: "f", dispatch_status: "failed" },
];

async function executions(lang) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "",
        innerHTML: "",
        value: "",
        disabled: false,
        hidden: false,
        classList: { add() {}, remove() {} },
        addEventListener(event, handler) {
          this[event] = handler;
        },
        querySelector: element,
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }
  let storedLang = lang;
  const context = vm.createContext({
    document: {
      documentElement: {},
      hidden: false,
      getElementById: element,
      querySelector: element,
      addEventListener() {},
    },
    localStorage: {
      getItem: () => storedLang,
      setItem(key, value) {
        storedLang = value;
      },
    },
    setInterval() {},
    async fetch() {
      return { ok: true, json: () => ({ items }) };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);
  return {
    element,
    async switchLanguage(value) {
      element("lang-switch").change({ target: { value } });
      await new Promise(setImmediate);
    },
  };
}

test("English aggregate total reads In progress while a running record stays Running", async () => {
  const { element } = await executions("en");
  assert.equal(element("metric-running-title").textContent, "In progress");
  assert.equal(element("metric-running-value").textContent, "4");
  assert.equal(element("metric-total-value").textContent, "6");
  assert.equal(element("metric-succeeded-value").textContent, "1");
  assert.equal(element("metric-failed-value").textContent, "1");
  const list = element("execution-list").innerHTML;
  assert.match(list, />Running</);
  assert.match(list, />Queued</);
  assert.match(list, />Retrying</);
  assert.match(list, />Waiting</);
});

test("language switch keeps the aggregate count and Chinese label", async () => {
  const { element, switchLanguage } = await executions("en");
  await switchLanguage("zh");
  assert.equal(element("metric-running-title").textContent, "进行中");
  assert.equal(element("metric-running-value").textContent, "4");
  assert.match(element("execution-list").innerHTML, />执行中</);
  await switchLanguage("en");
  assert.equal(element("metric-running-title").textContent, "In progress");
  assert.equal(element("metric-running-value").textContent, "4");
});
