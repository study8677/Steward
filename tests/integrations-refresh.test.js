const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/integrations.js"), "utf8");
const snapshot = {
  mcp_servers: [{ server: "calendar", enabled: true, configured: true }],
  skills: [{ skill: "summarize", enabled: true, installed: false }],
};

async function integrations(response, language) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(id === "capability-empty" ? ["hidden"] : []);
      elements.set(id, {
        textContent: id.endsWith("-value") ? "0" : "", innerHTML: "", value: "",
        addEventListener(event, handler) { this[event] = handler; },
        classList: {
          contains: (name) => classes.has(name),
          toggle(name, enabled = !classes.has(name)) {
            if (enabled) classes.add(name);
            else classes.delete(name);
            return enabled;
          },
        },
      });
    }
    return elements.get(id);
  }
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelectorAll: () => [] },
    localStorage: { getItem: () => language, setItem() {} },
    Date: class { toLocaleTimeString() { return "12:00"; } },
    async fetch() {
      if (response instanceof Error) throw response;
      if (response === "bad-json") return { ok: true, json: async () => { throw new SyntaxError("invalid JSON"); } };
      return response === null ? { ok: false, status: 503 } : { ok: true, json: async () => response };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);
  return {
    element,
    async refresh(value) {
      response = value;
      await element("refresh-integrations-btn").click();
    },
    search(value) {
      element("capability-search").value = value;
      element("capability-search").input();
    },
  };
}

for (const language of ["en", "zh"]) {
  const failureText = language === "en" ? /refresh.*fail|could not refresh/i : /刷新失败/;
  for (const failure of [null, new Error("offline"), "bad-json"]) {
    test(`initial integration refresh failure is distinct from empty data (${language}, ${String(failure)})`, async () => {
      const { element, refresh } = await integrations(failure, language);
      assert.match(element("capability-empty").textContent, failureText);
      assert.equal(element("capability-empty").classList.contains("hidden"), false);
      assert.equal(element("capability-grid").innerHTML, "");
      assert.equal(element("metric-enabled-value").textContent, "0");
      assert.match(element("integration-last-updated").textContent, /--$/);
      await refresh(snapshot);
      assert.match(element("capability-grid").innerHTML, /calendar/);
      assert.equal(element("capability-empty").classList.contains("hidden"), true);
      assert.doesNotMatch(element("capability-empty").textContent, failureText);
    });
  }

  test(`failed integration refresh keeps cards, metrics and filtering until recovery (${language})`, async () => {
    const { element, refresh, search } = await integrations(snapshot, language);
    const grid = element("capability-grid").innerHTML;
    const metrics = () => ["enabled", "mcp", "skill", "pending"].map(
      (name) => element(`metric-${name}-value`).textContent
    );
    assert.deepEqual(metrics(), ["2", "1", "1", "1"]);
    for (const failure of [null, new Error("offline"), "bad-json"]) {
      await refresh(failure);
      // Failure must leave the existing DOM intact, not rebuild old form drafts.
      assert.equal(element("capability-grid").innerHTML, grid);
      assert.deepEqual(metrics(), ["2", "1", "1", "1"]);
      assert.match(element("capability-empty").textContent, failureText);
      assert.equal(element("capability-empty").classList.contains("hidden"), false);
      assert.match(element("integration-last-updated").textContent, /--$/);
    }
    search("calendar");
    assert.match(element("capability-grid").innerHTML, /calendar/);
    assert.doesNotMatch(element("capability-grid").innerHTML, /summarize/);
    assert.match(element("capability-empty").textContent, failureText);
    assert.equal(element("capability-empty").classList.contains("hidden"), false);
    search("no-match");
    assert.equal(element("capability-grid").innerHTML, "");
    assert.match(element("capability-empty").textContent, failureText);
    search("");
    assert.equal(element("capability-grid").innerHTML, grid);
    await refresh({ mcp_servers: [], skills: [] });
    assert.equal(element("capability-grid").innerHTML, "");
    assert.deepEqual(metrics(), ["0", "0", "0", "0"]);
    assert.doesNotMatch(element("capability-empty").textContent, failureText);
    assert.equal(element("capability-empty").classList.contains("hidden"), false);
    assert.match(element("integration-last-updated").textContent, /12:00$/);
  });
}
