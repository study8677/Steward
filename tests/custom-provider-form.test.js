const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/integrations.js"), "utf8");
const defaults = {
  server: "", display_name: "", transport: "stdio", entry: "", auth_env: "", description: "",
};
const draft = { ...defaults, server: "example", display_name: "First", description: "Original" };

async function setup() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", disabled: false, classList: { toggle() {} },
        addEventListener(event, handler) { this[event] = handler; },
      });
    }
    return elements.get(id);
  }
  const form = element("custom-provider-form");
  form.values = { ...draft };
  form.reset = () => { form.values = { ...defaults }; };
  let settle;
  const requests = [];
  const pending = new Promise((resolve) => { settle = resolve; });
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelectorAll: () => [] },
    localStorage: { getItem: () => "en" },
    FormData: class {
      constructor(target) {
        const data = new FormData();
        for (const [name, value] of Object.entries(target.values)) data.append(name, value);
        return data;
      }
    },
    async fetch(url, options) {
      if (url === "/api/v1/integrations") return { ok: true, json: async () => ({}) };
      requests.push({ url, body: JSON.parse(options.body) });
      return pending;
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);

  const submitted = form.submit({ preventDefault() {} });
  assert.equal(element("custom-provider-submit-btn").disabled, true);
  assert.equal(element("custom-provider-result").textContent, "Loading...");
  assert.deepEqual(requests, [{
    url: "/api/v1/integrations/mcp/example/configure",
    body: { display_name: "First", transport: "stdio", description: "Original", auth_env: "", command: "" },
  }]);
  return {
    form, requests,
    async finish(ok) {
      settle({ ok });
      await submitted;
      assert.equal(element("custom-provider-submit-btn").disabled, false);
      assert.equal(element("custom-provider-result").textContent, ok ? "Configured." : "Failed to configure.");
      assert.equal(requests.length, 1);
    },
  };
}

test("successful custom provider save resets an unchanged form", async () => {
  const { form, finish } = await setup();
  await finish(true);
  assert.deepEqual(form.values, defaults);
});

for (const [name, edits] of [
  ["newer text", { display_name: "Second" }],
  ["newer empty text", { description: "" }],
  ["raw whitespace", { display_name: "First " }],
  ["changed transport and entry", { transport: "http", entry: "https://example.invalid/mcp" }],
]) {
  test("successful custom provider save preserves " + name, async () => {
    const { form, finish } = await setup();
    Object.assign(form.values, edits);
    await finish(true);
    assert.deepEqual(form.values, { ...draft, ...edits });
  });
}

test("failed custom provider save preserves newer edits", async () => {
  const { form, finish } = await setup();
  form.values.display_name = "Second";
  await finish(false);
  assert.deepEqual(form.values, { ...draft, display_name: "Second" });
});
