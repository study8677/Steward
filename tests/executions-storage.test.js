const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

const payload = {
  items: [
    {
      dispatch_id: "dispatch-1",
      plan_id: "plan-1",
      dispatch_status: "succeeded",
      intent_label: "Demo intent",
      total_steps: 1,
      succeeded_steps: 1,
    },
  ],
};

async function executions({
  storedLang = null,
  readError = false,
  writeError = false,
} = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "",
        innerHTML: "",
        disabled: false,
        value: "",
        classList: { add() {}, remove() {} },
        addEventListener(event, handler) {
          this[event] = handler;
        },
      });
    }
    return elements.get(id);
  }

  const fetched = [];
  const saved = [];
  const context = vm.createContext({
    console,
    document: {
      documentElement: { lang: "" },
      getElementById: element,
      addEventListener() {},
    },
    localStorage: {
      getItem(key) {
        if (readError) throw new Error("storage unavailable");
        return key === "steward_lang" ? storedLang : null;
      },
      setItem(key, value) {
        if (writeError) throw new Error("storage unavailable");
        saved.push([key, value]);
      },
    },
    setInterval() {},
    async fetch(url) {
      fetched.push(url);
      return { ok: true, status: 200, json: () => payload };
    },
  });

  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.

  return {
    element,
    fetched,
    saved,
    async switchLang(value) {
      const select = element("lang-switch");
      select.value = value;
      await select.change({ target: select });
      await new Promise(setImmediate);
    },
  };
}

test("uses the Chinese default and loads executions when storage cannot be read", async () => {
  const page = await executions({ readError: true });

  assert.equal(page.element("page-title").textContent, "执行结果中心");
  assert.equal(page.element("list-count").textContent, "1");
  assert.match(page.element("execution-list").innerHTML, /Demo intent/);
  assert.match(page.fetched[0], /lang=zh/);
});

test("falls back to Chinese when the stored language is unsupported", async () => {
  const page = await executions({ storedLang: "fr" });

  assert.equal(page.element("page-title").textContent, "执行结果中心");
  assert.equal(page.element("list-count").textContent, "1");
  assert.match(page.fetched[0], /lang=zh/);
});

test("keeps the stored language when it is supported", async () => {
  const page = await executions({ storedLang: "en" });

  assert.equal(page.element("page-title").textContent, "Execution Results");
  assert.equal(page.element("lang-switch").value, "en");
  assert.match(page.fetched[0], /lang=en/);
});

test("language switching updates labels even when persistence fails", async () => {
  const page = await executions({ readError: true, writeError: true });

  await page.switchLang("en");

  assert.equal(page.element("page-title").textContent, "Execution Results");
  assert.equal(page.element("lang-switch").value, "en");
  assert.match(page.fetched.at(-1), /lang=en/);

  await page.switchLang("zh");

  assert.equal(page.element("page-title").textContent, "执行结果中心");
  assert.match(page.fetched.at(-1), /lang=zh/);
});

test("language switching persists the preference when storage works", async () => {
  const page = await executions({ storedLang: "zh" });

  await page.switchLang("en");

  assert.deepEqual(page.saved, [["steward_lang", "en"]]);
  assert.equal(page.element("page-title").textContent, "Execution Results");
});
