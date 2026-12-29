const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/integrations.js"), "utf8");

class FakeClassList {
  constructor(classes = []) {
    this.items = new Set(classes.filter(Boolean));
  }
  add(...names) { names.forEach((name) => this.items.add(name)); }
  remove(...names) { names.forEach((name) => this.items.delete(name)); }
  contains(name) { return this.items.has(name); }
  toggle(name) {
    if (this.items.has(name)) {
      this.items.delete(name);
      return false;
    }
    this.items.add(name);
    return true;
  }
}

function matches(element, selector) {
  return selector.split(".").every((part, index) => {
    if (index === 0 && part) {
      return element.tagName === part.toUpperCase();
    }
    return part ? element.classList.contains(part) : true;
  });
}

class FakeElement {
  constructor(tag = "div", attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.textContent = "";
    this.placeholder = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.dataset = {};
    this.classList = new FakeClassList();
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    Object.assign(this, attrs);
  }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  reset() {}
  set innerHTML(value) {
    this._innerHTML = value;
    this.children = parseFragment(value, this);
  }
  get innerHTML() { return this._innerHTML || ""; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const result = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
}

function parseFragment(html, parent) {
  const roots = [];
  const stack = [{ children: roots }];
  const tokens = /<\/?([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g;
  let match;
  while ((match = tokens.exec(html)) !== null) {
    if (match[0].startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (match[0].startsWith("<")) {
      const tag = match[1].toLowerCase();
      if (["input", "br", "hr"].includes(tag)) continue;
      const el = new FakeElement(tag);
      for (const attr of (match[2] || "").matchAll(/([\w-]+)="([^"]*)"/g)) {
        const [, name, value] = attr;
        if (name === "class") {
          el.classList = new FakeClassList(value.split(/\s+/));
        } else if (name.startsWith("data-")) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
          el.dataset[key] = value;
        } else {
          el[name] = value;
        }
      }
      const current = stack[stack.length - 1];
      el.parentElement = current === stack[0] ? parent : current;
      (current.children || current).push(el);
      if (!["option"].includes(tag)) stack.push(el);
    } else if (match[3].trim()) {
      const current = stack[stack.length - 1];
      current.textContent += match[3];
    }
  }
  return roots;
}

const baseSnapshot = {
  mcp_servers: [
    { server: "github", display_name: "GitHub", enabled: false, configured: true, transport: "stdio" },
  ],
  skills: [
    { skill: "gh-fix-ci", display_name: "Fix CI", enabled: true, installed: true, source: "local" },
  ],
};

async function setup({ lang = "en", snapshot = baseSnapshot, onFetch } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, new FakeElement("div", { id }));
    }
    return elements.get(id);
  }
  const grid = element("capability-grid");
  const calls = [];
  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: element,
      querySelector: element,
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => lang },
    HTMLElement: FakeElement,
    HTMLFormElement: FakeElement,
    FormData: class {},
    Date: class { toLocaleTimeString() { return "12:00"; } },
    async fetch(url, options) {
      calls.push({ url, options });
      return onFetch(url, options, calls);
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);

  function card(kind, id) {
    return grid
      .querySelectorAll(".cap-card")
      .find((node) => node.dataset.kind === kind && node.dataset.id === encodeURIComponent(id));
  }
  async function toggle(kind, id) {
    const target = card(kind, id).querySelector(".cap-toggle-btn");
    await grid.listeners.click({ target });
    return target;
  }
  return { elements, grid, calls, card, toggle };
}

function feedback(item) {
  return item.querySelector(".cap-toggle-result");
}

function assertCollapsedConfig(item) {
  assert.ok(item.querySelector(".cap-config").classList.contains("hidden"));
}

function assertSnapshotState(item, { enabled, actionLabel, stateLabel }) {
  const button = item.querySelector(".cap-toggle-btn");
  assert.equal(button.disabled, false);
  assert.equal(button.dataset.enabled, enabled ? "1" : "0");
  assert.equal(button.textContent, actionLabel);
  assert.equal(item.querySelector(".cap-badges").querySelector(".badge").textContent, stateLabel);
}

test("HTTP 500 shows localized feedback on the card without changing unconfirmed state", async () => {
  const { card, toggle, calls } = await setup({
    onFetch: async (url) =>
      url === "/api/v1/integrations"
        ? { ok: true, json: async () => baseSnapshot }
        : { ok: false, status: 500 },
  });
  const before = card("mcp", "github");
  assertCollapsedConfig(before);

  await toggle("mcp", "github");

  assertCollapsedConfig(card("mcp", "github"));
  assert.match(feedback(card("mcp", "github")).textContent, /failed to enable/i);
  assertSnapshotState(card("mcp", "github"), {
    enabled: false,
    actionLabel: "Enable",
    stateLabel: "Disabled",
  });
  assert.equal(calls.filter((call) => call.url === "/api/v1/integrations").length, 1);
});

test("network rejection shows localized feedback and restores the button", async () => {
  const { card, toggle, calls } = await setup({
    lang: "zh",
    onFetch: async (url) => {
      if (url === "/api/v1/integrations") return { ok: true, json: async () => baseSnapshot };
      throw new Error("offline");
    },
  });
  assertCollapsedConfig(card("skill", "gh-fix-ci"));

  await toggle("skill", "gh-fix-ci");

  assertCollapsedConfig(card("skill", "gh-fix-ci"));
  assert.match(feedback(card("skill", "gh-fix-ci")).textContent, /停用失败/);
  assertSnapshotState(card("skill", "gh-fix-ci"), {
    enabled: true,
    actionLabel: "停用",
    stateLabel: "已启用",
  });
  assert.equal(calls.filter((call) => call.url === "/api/v1/integrations").length, 1);
});

test("successful retry clears stale feedback and confirms the refreshed state", async () => {
  let confirmed = baseSnapshot;
  let toggleResponse = { ok: false, status: 500 };
  const { card, toggle, calls } = await setup({
    onFetch: async (url) =>
      url === "/api/v1/integrations"
        ? { ok: true, json: async () => confirmed }
        : toggleResponse,
  });
  await toggle("mcp", "github");
  assert.match(feedback(card("mcp", "github")).textContent, /failed to enable/i);

  confirmed = {
    ...baseSnapshot,
    mcp_servers: [{ ...baseSnapshot.mcp_servers[0], enabled: true }],
  };
  toggleResponse = { ok: true };
  await toggle("mcp", "github");

  assert.equal(feedback(card("mcp", "github")).textContent, "");
  assertSnapshotState(card("mcp", "github"), {
    enabled: true,
    actionLabel: "Disable",
    stateLabel: "Enabled",
  });
  assert.equal(calls.filter((call) => call.url === "/api/v1/integrations/mcp/github/enable").length, 2);
  assert.equal(calls.filter((call) => call.url === "/api/v1/integrations").length, 2);
});

test("successful retry uses refreshed snapshot returned by the toggle endpoint", async () => {
  const fetchCalls = [];
  const handler = async (url) => {
    fetchCalls.push(url);
    if (url === "/api/v1/integrations") {
      const enabled = fetchCalls.includes("/api/v1/integrations/mcp/github/enable");
      return {
        ok: true,
        json: async () => ({
          ...baseSnapshot,
          mcp_servers: [{ ...baseSnapshot.mcp_servers[0], enabled }],
        }),
      };
    }
    return { ok: true };
  };
  const { card, toggle } = await setup({ onFetch: handler });

  await toggle("mcp", "github");

  assert.equal(feedback(card("mcp", "github")).textContent, "");
  assertSnapshotState(card("mcp", "github"), {
    enabled: true,
    actionLabel: "Disable",
    stateLabel: "Enabled",
  });
});
