const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");
const three = ["succeeded", "failed", "running"].map((status, index) => ({
  dispatch_id: `dispatch-${index}`, dispatch_status: status, intent: `intent ${index}`,
}));
const text = {
  en: { failed: "Refresh failed (HTTP 503)", empty: "No execution records.", updated: "Last updated:" },
  zh: { failed: "刷新失败（HTTP 503）", empty: "暂无执行记录", updated: "最后刷新：" },
};

async function executions(lang, response) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(id === "empty-text" ? ["hidden"] : []);
      elements.set(id, {
        textContent: "", innerHTML: "", value: "",
        addEventListener(event, handler) { this[event] = handler; },
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
        get hidden() { return classes.has("hidden"); },
      });
    }
    return elements.get(id);
  }
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, addEventListener() {}, hidden: false },
    localStorage: { getItem: () => lang, setItem() {} },
    setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      assert.match(url, /^\/api\/v1\/dashboard\/executions\?/);
      // A rejected fetch gives an Error of the page, not of this test.
      if (response === "offline") throw new (vm.runInContext("Error", context))("offline");
      return response === null ? { ok: false, status: 503 } : { ok: true, json: () => ({ items: response }) };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  const counts = () => ["list-count", "metric-total-value", "metric-running-value",
    "metric-succeeded-value", "metric-failed-value"].map((id) => element(id).textContent);
  return {
    element, counts,
    async refresh(value) {
      response = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
  };
}

for (const lang of ["en", "zh"]) {
  test(`${lang}: a failed refresh keeps the last list and metrics, and recovery clears the error`, async () => {
    const { element, counts, refresh } = await executions(lang, three);
    const updated = element("last-updated");
    const cards = element("execution-list").innerHTML;
    assert.equal((cards.match(/execution-card/g) || []).length, 3);
    assert.deepEqual(counts(), ["3", "3", "1", "1", "1"]);

    await refresh(null);
    assert.equal(element("execution-list").innerHTML, cards);
    assert.deepEqual(counts(), ["3", "3", "1", "1", "1"]);
    assert.ok(element("empty-text").hidden);
    assert.equal(updated.textContent, `${text[lang].updated} 12:00 · ${text[lang].failed}`);

    await refresh([]);
    assert.deepEqual(counts(), ["0", "0", "0", "0", "0"]);
    assert.equal(element("execution-list").innerHTML, "");
    assert.ok(!element("empty-text").hidden);
    assert.equal(element("empty-text").textContent, text[lang].empty);
    assert.equal(updated.textContent, `${text[lang].updated} 12:01`);
  });

  test(`${lang}: counts stay unknown until a refresh succeeds`, async () => {
    const { element, counts, refresh } = await executions(lang, null);
    assert.deepEqual(counts(), ["--", "--", "--", "--", "--"]);
    assert.ok(element("empty-text").hidden);
    assert.equal(element("execution-list").innerHTML, "");
    assert.equal(element("last-updated").textContent, `${text[lang].updated} -- · ${text[lang].failed}`);

    await refresh("offline");
    assert.match(element("last-updated").textContent, /-- · .*offline/);
    await refresh(three.slice(0, 1));
    assert.deepEqual(counts(), ["1", "1", "0", "1", "0"]);
    assert.equal(element("last-updated").textContent, `${text[lang].updated} 12:01`);
  });
}
