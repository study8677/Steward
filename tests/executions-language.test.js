const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

async function executionCenter(localStorage) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        classList: { add() {}, remove() {} },
        addEventListener(event, handler) { this[event] = handler; },
      });
    }
    return elements.get(id);
  }
  const requests = [];
  const document = { documentElement: {}, getElementById: element, addEventListener() {} };
  vm.runInNewContext(source, {
    document, localStorage, setInterval() {},
    async fetch(url) {
      requests.push(url);
      return { ok: true, json: () => ({ items: [{ dispatch_status: "succeeded" }] }) };
    },
  });
  await new Promise(setImmediate);
  return {
    check(lang, title) {
      assert.equal(element("lang-switch").value, lang);
      assert.equal(document.documentElement.lang, lang === "zh" ? "zh-CN" : "en");
      assert.equal(element("page-title").textContent, title);
      assert.equal(requests.at(-1), `/api/v1/dashboard/executions?limit=50&lang=${lang}`);
      assert.equal(element("list-count").textContent, "1");
      assert.equal(element("metric-succeeded-value").textContent, "1");
    },
    async switchTo(lang) {
      const select = element("lang-switch");
      select.value = lang;
      select.change({ target: select });
      await new Promise(setImmediate);
    },
    requests,
  };
}

for (const [caseName, getItem] of [
  ["blocked", () => { throw new Error("blocked"); }],
  ["unsupported", () => "fr"],
  ["missing", () => null],
]) {
  test(`the execution list loads in Chinese when the preference is ${caseName}`, async () => {
    const page = await executionCenter({ getItem });
    page.check("zh", "执行结果中心");
  });
}

test("a failed preference write still switches labels and refreshes the list", async () => {
  const page = await executionCenter({
    getItem: () => "zh",
    setItem() { throw new Error("blocked"); },
  });
  await page.switchTo("en");
  page.check("en", "Execution Results");
  await page.switchTo("zh");
  page.check("zh", "执行结果中心");
  assert.equal(page.requests.length, 3);
});

test("a saved language is restored and a new selection is persisted", async () => {
  const storage = new Map([["steward_lang", "en"]]);
  const page = await executionCenter({
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
  });
  page.check("en", "Execution Results");
  await page.switchTo("zh");
  page.check("zh", "执行结果中心");
  assert.equal(storage.get("steward_lang"), "zh");
  assert.equal(page.requests.length, 2);
});
