const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

function executions(language) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        classList: { add() {}, remove() {} },
        addEventListener(event, listener) { this[event] = listener; },
      });
    }
    return elements.get(id);
  }
  const requests = [];
  let poll;
  vm.runInNewContext(source, {
    document: { documentElement: {}, getElementById: element, addEventListener() {} },
    localStorage: { getItem: () => language, setItem() {} },
    setInterval(callback) { poll = callback; },
    fetch(url) {
      return new Promise((resolve) => {
        requests.push({
          lang: new URL(url, "https://example.test").searchParams.get("lang"),
          async finish(label) {
            resolve({ ok: !!label, status: 503, json: () => ({ items: [{ intent_label: label }] }) });
            await new Promise(setImmediate);
          },
        });
      });
    },
  });
  return {
    requests, poll, list: element("execution-list"), refresh: element("refresh-btn"),
    change(value) { element("lang-switch").change({ target: { value } }); },
  };
}

for (const [from, to, label] of [["zh", "en", "Write note"], ["en", "zh", "写笔记"]]) {
  test(`switching from ${from} to ${to} refreshes labels immediately`, async () => {
    const { requests, change, list, refresh, poll } = executions(from);
    change(to);
    poll();
    refresh.click();
    assert.deepEqual(requests.map((r) => r.lang), [from, to]);
    await requests[0].finish("outdated");
    assert.doesNotMatch(list.innerHTML, /outdated/);
    assert.equal(refresh.disabled, true);
    await requests[1].finish(label);
    assert.ok(list.innerHTML.includes(label));
    assert.equal(refresh.disabled, false);
    poll();
    assert.equal(requests[2].lang, to);
  });
}

test("rapid switches ignore both stale successes and late errors", async () => {
  const { requests, change, list, refresh } = executions("en");
  change("zh");
  change("en");
  assert.deepEqual(requests.map((r) => r.lang), ["en", "zh", "en"]);
  await requests[2].finish("Latest");
  await requests[0].finish("Original");
  await requests[1].finish(null);
  assert.match(list.innerHTML, /Latest/);
  assert.equal(refresh.disabled, false);
  refresh.click();
  assert.equal(requests[3].lang, "en");
});
