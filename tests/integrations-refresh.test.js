const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
  join(__dirname, "../src/steward/ui/static/integrations.js"),
  "utf8"
);

const snapshot = { mcp_servers: [], skills: [] };

function createPage({ failInitially = false } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "",
        innerHTML: "",
        value: "",
        placeholder: "",
        disabled: false,
        checked: false,
        dataset: {},
        classList: { toggle() { return false; }, contains() { return false; } },
        addEventListener(event, handler) { this[event] = handler; },
        reset() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }

  let time = "10:00:00";
  let calls = 0;
  let fail = failInitially;
  const storage = new Map([["steward_lang", "en"]]);
  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: element,
      querySelectorAll: () => [],
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
    },
    window: {},
    FormData: class {},
    HTMLElement: class {},
    HTMLFormElement: class {},
    setInterval() {},
    fetch: async () => {
      calls += 1;
      if (fail) throw new Error("offline");
      return { ok: true, status: 200, json: async () => snapshot };
    },
    Date: class {
      constructor() { this.fixedTime = time; }
      toLocaleTimeString() { return this.fixedTime; }
    },
  });
  vm.runInContext(source, context);

  return {
    element,
    get calls() { return calls; },
    setTime(value) { time = value; },
    setFail(value) { fail = value; },
    async refresh() { await element("refresh-integrations-btn").click(); },
    async setLanguage(value) {
      await element("lang-switch").change({ target: { value } });
    },
  };
}

const tick = () => new Promise(setImmediate);

test("initial, successful, failed and recovered refreshes show the real refresh time", async () => {
  const page = createPage();
  const updated = page.element("integration-last-updated");

  assert.equal(updated.textContent, "Last updated: --");

  await tick();
  assert.equal(page.calls, 1);
  assert.equal(updated.textContent, "Last updated: 10:00:00");

  // A failed refresh keeps the existing error state ("--") and does not advance time.
  page.setTime("10:05:00");
  page.setFail(true);
  await page.refresh();
  assert.equal(updated.textContent, "Last updated: --");

  // A later successful refresh advances the timestamp again.
  page.setTime("10:06:00");
  page.setFail(false);
  await page.refresh();
  assert.equal(updated.textContent, "Last updated: 10:06:00");
});

test("a failed first refresh keeps -- until a refresh succeeds", async () => {
  const page = createPage({ failInitially: true });
  const updated = page.element("integration-last-updated");

  await tick();
  assert.equal(page.calls, 1);
  assert.equal(updated.textContent, "Last updated: --");

  page.setTime("10:02:00");
  page.setFail(false);
  await page.refresh();
  assert.equal(updated.textContent, "Last updated: 10:02:00");
});

test("switching languages re-renders the stored refresh time without fetching again", async () => {
  const page = createPage();
  const updated = page.element("integration-last-updated");

  await tick();
  assert.equal(updated.textContent, "Last updated: 10:00:00");

  page.setTime("10:07:00");
  await page.setLanguage("zh");
  assert.equal(page.calls, 1, "changing language must not fetch another snapshot");
  assert.equal(updated.textContent, "最后刷新： 10:00:00");

  page.setTime("10:08:00");
  await page.setLanguage("en");
  assert.equal(page.calls, 1);
  assert.equal(updated.textContent, "Last updated: 10:00:00");

  // A language switch during an error state keeps showing "--".
  page.setFail(true);
  await page.refresh();
  page.setTime("10:09:00");
  await page.setLanguage("zh");
  assert.equal(page.calls, 2);
  assert.equal(updated.textContent, "最后刷新： --");
});
