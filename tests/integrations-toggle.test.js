const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
  join(__dirname, "../src/steward/ui/static/integrations.js"),
  "utf8"
);

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c); else set.delete(c);
      return force;
    },
  };
}

function makeEl(tag = "div", classes = []) {
  const listeners = new Map();
  return {
    tag,
    textContent: "",
    innerHTML: "",
    disabled: false,
    dataset: {},
    classList: makeClassList(classes),
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    getListener(ev) { return listeners.get(ev); },
    setAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
  };
}

async function setup() {
  const els = new Map();
  const feedbackEl = makeEl("p", ["cap-toggle-feedback", "hidden"]);
  const cardEl = makeEl("div", ["cap-card"]);
  cardEl.querySelector = (sel) => (sel === ".cap-toggle-feedback" ? feedbackEl : null);

  const toggleBtn = makeEl("button", ["cap-toggle-btn"]);
  toggleBtn.dataset = { kind: "mcp", id: "github", enabled: "0" };
  toggleBtn.closest = (sel) => {
    if (sel === ".cap-toggle-btn") return toggleBtn;
    if (sel === ".cap-card") return cardEl;
    return null;
  };

  function getEl(id) {
    if (!els.has(id)) els.set(id, makeEl());
    return els.get(id);
  }

  let nextToggleResponse = { ok: true, json: async () => ({}) };
  let refreshCount = 0;

  const context = vm.createContext({
    document: {
      documentElement: { lang: "en" },
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: { getItem: () => "en", setItem() {} },
    HTMLElement: class {},
    HTMLFormElement: class {},
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    async fetch(url, opts) {
      if (opts && opts.method === "POST" && url.includes("/api/v1/integrations/")) {
        if (nextToggleResponse instanceof Error) throw nextToggleResponse;
        return nextToggleResponse;
      }
      refreshCount += 1;
      return { ok: true, json: async () => ({ mcp_servers: [{ server: "github" }], skills: [] }) };
    },
  });
  context.HTMLElement = Object.getPrototypeOf(toggleBtn).constructor;

  vm.runInContext(source, context);
  await new Promise(setImmediate);

  const grid = getEl("capability-grid");
  const clickHandler = grid.getListener("click");
  let currentFeedbackEl = feedbackEl;
  grid.querySelector = () => currentFeedbackEl;

  return {
    toggleBtn,
    feedbackEl,
    getRefreshCount: () => refreshCount,
    grid,
    switchLanguage(lang) {
      getEl("lang-switch").getListener("change")({ target: { value: lang } });
    },
    replaceCard() {
      currentFeedbackEl = makeEl("p", ["cap-toggle-feedback", "hidden"]);
      return currentFeedbackEl;
    },
    async click(response) {
      nextToggleResponse = response;
      await clickHandler({ target: toggleBtn });
    },
  };
}

test("shows feedback on HTTP 500, network error, and clears on successful retry", async () => {
  const { toggleBtn, feedbackEl, getRefreshCount, click } = await setup();
  const initialRefreshes = getRefreshCount();

  // HTTP 500
  await click({ ok: false, status: 500 });
  assert.equal(toggleBtn.disabled, false);
  assert.equal(feedbackEl.classList.contains("hidden"), false);
  assert.match(feedbackEl.textContent, /failed/i);
  assert.equal(getRefreshCount(), initialRefreshes);

  // Network rejection
  await click(new Error("network down"));
  assert.equal(toggleBtn.disabled, false);
  assert.equal(feedbackEl.classList.contains("hidden"), false);
  assert.match(feedbackEl.textContent, /failed/i);
  assert.equal(getRefreshCount(), initialRefreshes);

  // Successful retry clears feedback and refreshes
  await click({ ok: true, json: async () => ({}) });
  assert.equal(toggleBtn.disabled, false);
  assert.equal(feedbackEl.classList.contains("hidden"), true);
  assert.equal(feedbackEl.textContent, "");
  assert.equal(getRefreshCount(), initialRefreshes + 1);
});

test("delayed failure reaches the re-rendered card and survives later renders", async () => {
  const { grid, click, switchLanguage, replaceCard } = await setup();

  let reject;
  const pending = click(new Promise((_, r) => { reject = r; }));

  switchLanguage("zh");
  const newFeedbackEl = replaceCard();
  reject(new Error("network down"));
  await pending;

  assert.equal(newFeedbackEl.classList.contains("hidden"), false);
  assert.ok(newFeedbackEl.textContent);

  switchLanguage("en");
  assert.match(grid.innerHTML, /role="alert">Failed to update status/);
});