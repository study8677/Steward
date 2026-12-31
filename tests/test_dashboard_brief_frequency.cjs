const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { setImmediate } = require("node:timers/promises");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const staticDir = join(__dirname, "../src/steward/ui/static");
const dashboardHtml = readFileSync(join(staticDir, "dashboard.html"), "utf8");
const dashboardScript = readFileSync(join(staticDir, "dashboard.js"), "utf8");
const frequencySelect = dashboardHtml.match(
  /<select id="brief-frequency-hours">([\s\S]*?)<\/select>/,
)[1];
const frequencyOptions = new Set(
  Array.from(frequencySelect.matchAll(/<option value="(\d+)">/g), ([, value]) => value),
);

function createDashboard(frequencyHours) {
  const elements = new Map();
  const requests = [];
  let settings = { frequency_hours: frequencyHours, content_level: "medium" };

  function getElement(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "",
        addEventListener(event, handler) {
          this[event] = handler;
        },
        querySelector: getElement,
        setAttribute() {},
      });
    }
    return elements.get(id);
  }

  const frequency = getElement("brief-frequency-hours");
  let selectedFrequency = "1";
  Object.defineProperty(frequency, "value", {
    get: () => selectedFrequency,
    set: (value) => {
      selectedFrequency = frequencyOptions.has(value) ? value : "";
    },
  });

  runInNewContext(dashboardScript, {
    console: { warn() {}, error: console.error },
    document: {
      documentElement: {},
      getElementById: getElement,
      querySelector: getElement,
      addEventListener() {},
    },
    fetch: async (path, options) => {
      if (path === "/api/v1/briefs/settings") {
        if (options?.method === "PUT") {
          settings = JSON.parse(options.body);
          requests.push(settings);
        }
        return { ok: true, json: async () => settings };
      }
      return { ok: true, json: async () => ({}) };
    },
    localStorage: { getItem: () => null },
    setInterval() {},
    window: {},
  });

  return {
    frequency,
    level: getElement("brief-content-level"),
    save: getElement("brief-settings-save-btn").click,
    requests,
  };
}

for (let hours = 1; hours <= 24; hours += 1) {
  test(`saving only the detail level preserves ${hours}h`, async () => {
    const { frequency, level, save, requests } = createDashboard(hours);
    await setImmediate();
    assert.equal(frequency.value, String(hours));
    level.value = "rich";
    await save();
    assert.deepEqual(requests, [{ frequency_hours: hours, content_level: "rich" }]);
    assert.equal(frequency.value, String(hours));
  });
}

test("saves an intentional change from a non-preset frequency to a preset", async () => {
  const { frequency, save, requests } = createDashboard(23);
  await setImmediate();
  frequency.value = "6";
  await save();
  assert.deepEqual(requests, [{ frequency_hours: 6, content_level: "medium" }]);
  assert.equal(frequency.value, "6");
});
