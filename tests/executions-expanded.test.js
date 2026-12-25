const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
  join(__dirname, "../src/steward/ui/static/executions.js"),
  "utf8",
);

function createMockElement(id = "") {
  const listeners = new Map();
  return {
    id,
    value: "",
    disabled: false,
    textContent: "",
    innerHTML: "",
    classList: {
      add() {},
      remove() {},
      toggle() { return false; },
    },
    addEventListener(event, handler, capture = false) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ handler, capture });
    },
    dispatch(event, eventObj = {}) {
      for (const { handler } of listeners.get(event) || []) {
        handler({ target: this, preventDefault() {}, ...eventObj });
      }
    },
    querySelector() { return createMockElement(); },
    querySelectorAll() { return []; },
  };
}

function setupExecutions(initialItems) {
  const elements = new Map();
  let currentItems = initialItems;
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };

  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: getEl,
      querySelector: getEl,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: { getItem: () => "en", setItem() {} },
    setInterval() {},
    Date: class {
      toLocaleTimeString() { return "12:00:00"; }
    },
    async fetch(url) {
      if (url.startsWith("/api/v1/dashboard/executions")) {
        return { ok: true, json: async () => ({ items: currentItems }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  vm.runInContext(source, context);
  return {
    getEl,
    setItems(items) { currentItems = items; },
    async refresh() {
      await getEl("refresh-btn").dispatch("click");
      await new Promise((r) => setTimeout(r, 10));
    },
  };
}

function isPanelOpen(html, dispatchId) {
  const marker = `data-dispatch-id="${dispatchId}"`;
  const idx = html.indexOf(marker);
  assert.notEqual(idx, -1, `Expected panel for ${dispatchId}`);
  const tagEnd = html.indexOf(">", idx);
  return html.slice(idx, tagEnd).includes(" open");
}

test("preserves expanded/collapsed execution details across refreshes, reordering, new items, and prunes removed items", async () => {
  const okItem = { dispatch_id: "d-ok", dispatch_status: "succeeded", intent: "a", attempts: [] };
  const failItem = { dispatch_id: "d-fail", dispatch_status: "failed", intent: "b", attempts: [] };
  const { getEl, setItems, refresh } = setupExecutions([okItem, failItem]);
  await new Promise((r) => setTimeout(r, 10));

  const listEl = getEl("execution-list");
  assert.equal(isPanelOpen(listEl.innerHTML, "d-ok"), false);
  assert.equal(isPanelOpen(listEl.innerHTML, "d-fail"), true);

  // User manually expands succeeded item and collapses failed item
  const toggle = (dispatchId, open) => {
    listEl.dispatch("toggle", {
      target: {
        matches: (sel) => sel === "details.attempts-panel",
        dataset: { dispatchId },
        open,
      },
    });
  };
  toggle("d-ok", true);
  toggle("d-fail", false);

  // Same-order refresh preserves user choices
  await refresh();
  assert.equal(isPanelOpen(listEl.innerHTML, "d-ok"), true);
  assert.equal(isPanelOpen(listEl.innerHTML, "d-fail"), false);

  // Reordering + adding a new failed item preserves existing choices and uses default for new item
  const newFail = { dispatch_id: "d-new-fail", dispatch_status: "failed", intent: "c", attempts: [] };
  setItems([newFail, failItem, okItem]);
  await refresh();
  assert.equal(isPanelOpen(listEl.innerHTML, "d-ok"), true);
  assert.equal(isPanelOpen(listEl.innerHTML, "d-fail"), false);
  assert.equal(isPanelOpen(listEl.innerHTML, "d-new-fail"), true);

  // Removing d-ok prunes its stale state; if re-added later it reverts to default (collapsed)
  setItems([failItem]);
  await refresh();
  setItems([okItem, failItem]);
  await refresh();
  assert.equal(isPanelOpen(listEl.innerHTML, "d-ok"), false);
});
