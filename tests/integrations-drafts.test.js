const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
  join(__dirname, "../src/steward/ui/static/integrations.js"),
  "utf8",
);

function createMockElement(id = "") {
  const listeners = new Map();
  return {
    id,
    value: "",
    checked: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    dataset: {},
    classList: {
      toggle() {
        return false;
      },
      add() {},
      remove() {},
    },
    addEventListener(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    dispatch(event, eventObj = {}) {
      for (const handler of listeners.get(event) || []) {
        handler({ target: this, preventDefault() {}, ...eventObj });
      }
    },
    querySelector() {
      return createMockElement();
    },
    querySelectorAll() {
      return [];
    },
  };
}

function setupIntegrations() {
  const elements = new Map();
  const tabButtons = [
    Object.assign(createMockElement("tab-all"), { dataset: { filter: "all" } }),
    Object.assign(createMockElement("tab-mcp"), { dataset: { filter: "mcp" } }),
    Object.assign(createMockElement("tab-skill"), { dataset: { filter: "skill" } }),
  ];

  function getEl(id) {
    if (!elements.has(id)) {
      elements.set(id, createMockElement(id));
    }
    return elements.get(id);
  }

  let capabilitiesState = {
    mcp_servers: [
      {
        server: "alpha",
        display_name: "Alpha MCP",
        transport: "stdio",
        command: "npx alpha",
        endpoint: "",
        auth_env: "",
        description: "Original MCP desc",
        enabled: true,
        configured: true,
      },
    ],
    skills: [
      {
        skill: "alpha",
        display_name: "Alpha Skill",
        source: "local",
        description: "Original Skill desc",
        enabled: true,
        installed: true,
      },
    ],
  };

  const storage = new Map([["steward_lang", "en"]]);
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };

  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: getEl,
      querySelector: getEl,
      querySelectorAll: (sel) => (sel === ".tab-btn" ? tabButtons : []),
      addEventListener() {},
    },
    localStorage,
    HTMLElement: class {},
    HTMLFormElement: class {},
    FormData: class {
      constructor(form) {
        this.entries = Object.entries(form._values || {});
      }
      forEach(cb) {
        for (const [k, v] of this.entries) cb(v, k);
      }
    },
    Date: class {
      toLocaleTimeString() {
        return "12:00:00";
      }
    },
    async fetch(url, opts = {}) {
      if (url === "/api/v1/integrations") {
        return { ok: true, json: async () => capabilitiesState };
      }
      if (url.endsWith("/configure") && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        const skill = capabilitiesState.skills[0];
        capabilitiesState.skills[0] = {
          ...skill,
          ...body,
          description: `${body.description} [saved]`,
        };
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  vm.runInContext(source, context);
  return { getEl, tabButtons, storage, context };
}

function extractInputValues(html, kind, id) {
  const marker = `data-kind="${kind}" data-id="${encodeURIComponent(id)}"`;
  const idx = html.indexOf(`<form class="cap-config-form" ${marker}`);
  assert.notEqual(idx, -1, `Expected form for ${kind}:${id}`);
  const endIdx = html.indexOf("</form>", idx);
  const block = html.slice(idx, endIdx);
  const readVal = (name) => {
    const m = block.match(new RegExp(`name="${name}" value="([^"]*)"`));
    return m ? m[1] : null;
  };
  return {
    display_name: readVal("display_name"),
    source: readVal("source"),
    description: readVal("description"),
  };
}

test("preserves unsaved ordinary text drafts across filters, search, and language switch, isolated by kind:id, and clears on save", async () => {
  const { getEl, tabButtons, storage, context } = setupIntegrations();
  await new Promise(setImmediate);

  const grid = getEl("capability-grid");
  const editField = (kind, id, name, value) => {
    const form = { dataset: { kind, id: encodeURIComponent(id) } };
    grid.dispatch("input", {
      target: { name, value, closest: (sel) => (sel === ".cap-config-form" ? form : null) },
    });
  };

  // Edit skill:alpha without touching mcp:alpha (same id, different kind)
  editField("skill", "alpha", "display_name", "Draft Skill Name");
  editField("skill", "alpha", "source", "github:draft/repo");
  editField("skill", "alpha", "description", "Draft Skill Desc");

  // Search hides both cards, then clears search to restore
  const searchEl = getEl("capability-search");
  searchEl.value = "nonexistent-filter-term";
  searchEl.dispatch("input");
  assert.equal(grid.innerHTML, "");
  searchEl.value = "";
  searchEl.dispatch("input");

  // Switch tabs (mcp -> all), toggle checkboxes, switch language
  tabButtons[1].dispatch("click");
  tabButtons[0].dispatch("click");
  getEl("only-enabled").checked = true;
  getEl("only-enabled").dispatch("change");
  getEl("only-enabled").checked = false;
  getEl("only-enabled").dispatch("change");
  getEl("only-needs-config").checked = true;
  getEl("only-needs-config").dispatch("change");
  getEl("only-needs-config").checked = false;
  getEl("only-needs-config").dispatch("change");
  getEl("lang-switch").dispatch("change", { target: { value: "zh" } });

  // Verify skill:alpha kept its drafts and mcp:alpha stayed untouched
  assert.deepEqual(extractInputValues(grid.innerHTML, "skill", "alpha"), {
    display_name: "Draft Skill Name",
    source: "github:draft/repo",
    description: "Draft Skill Desc",
  });
  assert.deepEqual(extractInputValues(grid.innerHTML, "mcp", "alpha"), {
    display_name: "Alpha MCP",
    source: null,
    description: "Original MCP desc",
  });

  // Drafts must NOT be persisted in localStorage
  assert.deepEqual([...storage.keys()], ["steward_lang"]);

  // Submit skill:alpha form -> clears draft and reflects saved baseline
  const fakeForm = Object.assign(new context.HTMLFormElement(), {
    classList: { contains: (c) => c === "cap-config-form" },
    dataset: { kind: "skill", id: encodeURIComponent("alpha") },
    parentElement: { querySelector: () => null },
    _values: {
      display_name: "Draft Skill Name",
      source: "github:draft/repo",
      description: "Draft Skill Desc",
    },
  });
  grid.dispatch("submit", { target: fakeForm });
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(extractInputValues(grid.innerHTML, "skill", "alpha"), {
    display_name: "Draft Skill Name",
    source: "github:draft/repo",
    description: "Draft Skill Desc [saved]",
  });
});

test("preserves edits made while a save request is pending instead of overwriting with the saved snapshot", async () => {
  const { getEl, context } = setupIntegrations();
  await new Promise(setImmediate);

  const grid = getEl("capability-grid");
  const editField = (kind, id, name, value) => {
    const form = { dataset: { kind, id: encodeURIComponent(id) } };
    grid.dispatch("input", {
      target: { name, value, closest: (sel) => (sel === ".cap-config-form" ? form : null) },
    });
  };

  let releaseSave;
  const origFetch = context.fetch;
  context.fetch = async (url, opts = {}) => {
    if (url.endsWith("/configure") && opts.method === "POST") {
      await new Promise((resolve) => {
        releaseSave = resolve;
      });
    }
    return origFetch(url, opts);
  };

  // Edit A and submit
  editField("skill", "alpha", "display_name", "Edit A");
  editField("skill", "alpha", "source", "github:a/repo");
  editField("skill", "alpha", "description", "Desc A");

  const fakeForm = Object.assign(new context.HTMLFormElement(), {
    classList: { contains: (c) => c === "cap-config-form" },
    dataset: { kind: "skill", id: encodeURIComponent("alpha") },
    parentElement: { querySelector: () => null },
    _values: {
      display_name: "Edit A",
      source: "github:a/repo",
      description: "Desc A",
    },
  });
  grid.dispatch("submit", { target: fakeForm });
  await new Promise(setImmediate);

  // While save A is still pending, user edits display_name to B
  editField("skill", "alpha", "display_name", "Edit B");

  // Resolve save A -> B must be preserved while unchanged fields reflect saved baseline
  releaseSave();
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(extractInputValues(grid.innerHTML, "skill", "alpha"), {
    display_name: "Edit B",
    source: "github:a/repo",
    description: "Desc A [saved]",
  });
});

test("clearing an existing description while saving another field preserves the blank description draft", async () => {
  const { getEl, context } = setupIntegrations();
  await new Promise(setImmediate);

  const grid = getEl("capability-grid");
  const editField = (kind, id, name, value) => {
    const form = { dataset: { kind, id: encodeURIComponent(id) } };
    grid.dispatch("input", {
      target: { name, value, closest: (sel) => (sel === ".cap-config-form" ? form : null) },
    });
  };

  editField("skill", "alpha", "display_name", "Updated Alpha");
  editField("skill", "alpha", "description", "");

  const fakeForm = Object.assign(new context.HTMLFormElement(), {
    classList: { contains: (c) => c === "cap-config-form" },
    dataset: { kind: "skill", id: encodeURIComponent("alpha") },
    parentElement: { querySelector: () => null },
    _values: {
      display_name: "Updated Alpha",
      source: "local",
      description: "",
    },
  });

  grid.dispatch("submit", { target: fakeForm });
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(extractInputValues(grid.innerHTML, "skill", "alpha"), {
    display_name: "Updated Alpha",
    source: "local",
    description: "",
  });
});
