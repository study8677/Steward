const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/executions.js"), "utf8");

function loadRenderer(lang) {
  const context = {
    document: {
      documentElement: {},
      addEventListener() {},
      getElementById: () => ({
        addEventListener() {},
        classList: { add() {}, remove() {} },
      }),
    },
    localStorage: { getItem: () => lang },
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
    setInterval() {},
  };
  vm.runInNewContext(source, context);
  return context.renderAttempt;
}

for (const [lang, label] of Object.entries({ zh: "耗时", en: "Duration" })) {
  const render = loadRenderer(lang);
  for (const ms of [0, 42]) {
    test(`${lang}: show a ${ms} ms attempt`, () => {
      const html = render({ duration_ms: ms });
      assert.ok(html.includes(`<div class="attempt-duration">${label} ${ms} ms</div>`));
    });
  }

  test(`${lang}: omit a missing duration`, () => {
    assert.doesNotMatch(render({}), /attempt-duration/);
  });

  test(`${lang}: omit a null duration`, () => {
    assert.doesNotMatch(render({ duration_ms: null }), /attempt-duration/);
  });
}
