const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../../src/steward/ui/static/integrations.js"), "utf8");

async function loadIntegrations({ initialLang = "en", fetchImpl } = {}) {
  const elements = new Map();
  const storage = new Map([["steward_lang", initialLang]]);
  const fetchCalls = [];

  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        innerHTML: "",
        value: "",
        checked: false,
        disabled: false,
        dataset: {},
        classList: {
          toggle() {},
          add() {},
          remove() {},
          contains: () => false,
        },
        addEventListener(event, handler) {
          this[`on_${event}`] = handler;
        },
        setAttribute() {},
        reset() {},
        querySelector: () => element(`${id}:child`),
        querySelectorAll: () => [],
        closest: () => null,
      });
    }
    return elements.get(id);
  }

  // Prefill Chinese waiting text as rendered in integrations.html
  element("integration-result").textContent = "等待配置";
  element("custom-provider-result").textContent = "等待操作";
  element("tab-all").dataset.tab = "all";
  element("tab-mcp").dataset.tab = "mcp";
  element("tab-skill").dataset.tab = "skill";

  class FakeFormData {
    constructor(form) {
      this._form = form;
    }
    get(key) {
      return this._form[key] ?? "";
    }
  }

  const context = vm.createContext({
    document: {
      documentElement: { lang: initialLang },
      getElementById: element,
      querySelector: element,
      querySelectorAll: () => [],
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    FormData: FakeFormData,
    HTMLElement: class {},
    setInterval() {},
    setTimeout,
    clearTimeout,
    Date,
    async fetch(url, opts) {
      fetchCalls.push({ url, opts });
      if (fetchImpl) {
        return fetchImpl(url, opts);
      }
      if (url === "/api/v1/integrations/state") {
        return { ok: true, json: async () => ({ mcp_servers: [], skills: [] }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  vm.runInContext(source, context);
  await new Promise(setImmediate);

  return { element, fetchCalls, storage };
}

test("initial English mode translates prefilled Chinese waiting statuses", async () => {
  const { element } = await loadIntegrations({ initialLang: "en" });
  assert.equal(element("integration-result").textContent, "Waiting for configuration");
  assert.equal(element("custom-provider-result").textContent, "Waiting for action");
});

test("switching language translates failed form statuses while preserving form values and avoiding extra requests", async () => {
  const { element, fetchCalls } = await loadIntegrations({
    initialLang: "en",
    fetchImpl: async (url) => {
      if (url === "/api/v1/integrations/state") {
        return { ok: true, json: async () => ({ mcp_servers: [], skills: [] }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });

  element("integration-text").value = "enable github mcp";
  await element("integration-form").on_submit({ preventDefault() {} });
  assert.equal(element("integration-result").textContent, "Failed to apply.");

  const customForm = element("custom-provider-form");
  customForm.server = "my-mcp";
  customForm.transport = "stdio";
  customForm.entry = "npx server";
  await customForm.on_submit({ preventDefault() {} });
  assert.equal(element("custom-provider-result").textContent, "Failed to configure.");

  const callsBeforeSwitch = fetchCalls.length;
  element("lang-switch").on_change({ target: { value: "zh" } });

  assert.equal(element("integration-result").textContent, "应用失败");
  assert.equal(element("custom-provider-result").textContent, "配置失败");
  assert.equal(element("integration-text").value, "enable github mcp");
  assert.equal(fetchCalls.length, callsBeforeSwitch);
});

test("dynamic response status without a UI status key is preserved on language switch", async () => {
  const { element } = await loadIntegrations({ initialLang: "en" });
  const nlStatus = element("integration-result");
  delete nlStatus.dataset.statusKey;
  nlStatus.textContent = "Custom backend error: timeout 504";

  element("lang-switch").on_change({ target: { value: "zh" } });
  assert.equal(nlStatus.textContent, "Custom backend error: timeout 504");
});
