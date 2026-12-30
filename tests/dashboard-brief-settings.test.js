const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");

async function dashboard(lang, firstRead) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", value: "", addEventListener(event, handler) { this[event] = handler; },
        setAttribute() {}, querySelector: element, querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }
  let read = firstRead;
  let put = { ok: false, status: 503 };
  const calls = [];
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => lang }, window: {}, setInterval() {}, console,
    async fetch(url, options = {}) {
      if (url === "/api/v1/briefs/settings") {
        if (options.method === "PUT") {
          calls.push({ method: "PUT", body: JSON.parse(options.body) });
          return put;
        }
        calls.push({ method: "GET" });
        if (read instanceof Error) throw read;
        return read;
      }
      return { ok: true, json: () => ({}) };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);
  return {
    element, calls,
    async refresh(value) { read = value; await element("refresh-btn").click(); },
    async save(value = put) { put = value; await element("brief-settings-save-btn").click(); },
  };
}

const successfulRead = { ok: true, json: () => ({ frequency_hours: 8, content_level: "detailed" }) };
for (const [lang, loadError, saveError, waiting] of [
  ["en", "Failed to load brief settings", "Failed to update brief settings", "Waiting for settings"],
  ["zh", "简报设置加载失败", "简报设置更新失败", "等待设置"],
]) {
  test(`brief settings GET HTTP failure has a distinct localized load error (${lang})`, async () => {
    const d = await dashboard(lang, { ok: false, status: 503 });
    assert.equal(d.element("brief-settings-status").textContent, loadError);
    assert.deepEqual(d.calls, [{ method: "GET" }]);
  });
  test(`failed GET retries and restores status and fields (${lang})`, async () => {
    const d = await dashboard(lang, new Error("offline"));
    assert.equal(d.element("brief-settings-status").textContent, loadError);
    await d.refresh(successfulRead);
    assert.equal(d.element("brief-frequency-hours").value, "8");
    assert.equal(d.element("brief-content-level").value, "detailed");
    assert.equal(d.element("brief-settings-status").textContent, waiting);
    await d.refresh({ ok: false, status: 503 });
    assert.deepEqual(d.calls, [{ method: "GET" }, { method: "GET" }]);
  });
  test(`PUT failure preserves save message and the edited fields (${lang})`, async () => {
    const d = await dashboard(lang, successfulRead);
    d.element("brief-frequency-hours").value = "6";
    d.element("brief-content-level").value = "low";
    await d.save();
    assert.equal(d.element("brief-settings-status").textContent, saveError);
    assert.equal(d.element("brief-frequency-hours").value, "6");
    assert.equal(d.element("brief-content-level").value, "low");
    assert.equal(d.element("brief-settings-save-btn").disabled, false);
    assert.deepEqual(d.calls, [{method:"GET"}, {method:"PUT",body:{frequency_hours:6,content_level:"low"}}]);
  });
}
