const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");
const initial = {
  pending_confirmations: [{ plan_id: "one" }],
  open_conflicts: [{ conflict_id: "old" }],
};

async function dashboard(snapshot, language = "en") {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", addEventListener(event, handler) { this[event] = handler; },
        setAttribute() {}, querySelector: element, querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  }
  const notifications = [];
  const requests = [];
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { notifications.push(body); }
  }
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => language, setItem() {} },
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url) {
      requests.push(url);
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      const result = await snapshot;
      if (result instanceof Error) throw result;
      return result === null ? { ok: false, status: 503 } : { ok: true, json: () => result };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications, requests,
    changeLanguage(value) {
      element("lang-switch").change({ target: { value } });
    },
    async refresh(value) {
      snapshot = value;
      time = "12:01";
      await element("refresh-btn").click();
    },
  };
}

test("failed refresh keeps the snapshot, timestamp and notification baseline", async () => {
  const { element, notifications, refresh } = await dashboard(initial);
  const updated = element("last-updated");
  const pending = element("pending-list").innerHTML;
  assert.match(pending, /Plan one/);
  await refresh(null);
  assert.equal(element("pending-list").innerHTML, pending);
  assert.equal(element("conflict-badge").textContent, "1");
  assert.match(updated.textContent, /12:00/);
  assert.match(updated.textContent, /failed/i);
  await element("brief-view-btn").click();
  assert.match(updated.textContent, /12:00/);
  await refresh(initial);
  assert.equal(updated.textContent, "Last updated: 12:01");
  assert.deepEqual(notifications, []);

  await refresh(new Error("offline"));
  await refresh({ ...initial, pending_confirmations: [...initial.pending_confirmations, { plan_id: "two" }] });
  assert.deepEqual(notifications, ["1 new plans waiting"]);
});

const logs = Array.from({ length: 12 }, (_, i) => ({
  title: `Log <${i}>`,
  timestamp: `2026-12-31T${String(i).padStart(2, "0")}:00:00Z`,
  detail: `Detail ${i} & <text>`,
  ...(i % 3 ? { kind: "worker.custom" } : {}),
}));

for (const language of ["en", "zh"]) {
  const next = language === "en" ? "zh" : "en";
  const kind = { en: "log", zh: "日志" };
  const empty = { en: "No runtime logs.", zh: "暂无运行日志" };
  const failed = { en: /failed/, zh: /刷新失败/ };
  for (const records of [[], logs]) {
    for (const stale of [false, true]) {
      test(`runtime logs retranslate immediately (${language}, ${records.length} items, stale=${stale})`, async () => {
        const { element, refresh, changeLanguage, requests, notifications } = await dashboard(
          { ...initial, recent_logs: records }, language
        );
        const before = element("runtime-logs").innerHTML;
        const expected = records.length
          ? before.replaceAll(` &middot; ${kind[language]}</div>`, ` &middot; ${kind[next]}</div>`)
          : before.replace(empty[language], empty[next]);
        if (stale) await refresh(null);
        let resolve;
        const pending = refresh(new Promise((done) => { resolve = done; }));
        await new Promise(setImmediate);
        const count = requests.length;
        changeLanguage(next);
        assert.equal(element("runtime-logs").innerHTML, expected);
        assert.equal(requests.length, count);
        assert.deepEqual(notifications, []);
        assert.match(element("last-updated").textContent, /12:00/);
        if (stale) assert.match(element("last-updated").textContent, failed[next]);
        if (records.length) {
          assert.equal((expected.match(/class="list-item log-item"/g) || []).length, 10);
          assert.match(expected, /worker\.custom/);
          assert.doesNotMatch(expected, /Log &lt;10&gt;/);
        }
        resolve(null);
        await pending;
        assert.equal(element("runtime-logs").innerHTML, expected);
        assert.match(element("last-updated").textContent, failed[next]);

        await refresh({ ...initial, recent_logs: [{ title: "Recovered", detail: "new data" }] });
        assert.match(element("runtime-logs").innerHTML, /Recovered/);
        assert.match(element("runtime-logs").innerHTML, new RegExp(` &middot; ${kind[next]}</div>`));
        assert.deepEqual(notifications, []);
        const recovered = element("runtime-logs").innerHTML;
        const requestCount = requests.length;
        changeLanguage(language);
        assert.equal(element("runtime-logs").innerHTML,
          recovered.replace(` &middot; ${kind[next]}</div>`, ` &middot; ${kind[language]}</div>`));
        await new Promise(setImmediate);
        // Keep the existing language-switch refresh, without extra log fetches.
        assert.deepEqual(requests.slice(requestCount).sort(), [
          "/api/v1/briefs/latest", "/api/v1/dashboard/snapshot",
        ]);
        assert.deepEqual(notifications, []);
        await refresh({ ...initial, pending_confirmations: [{ plan_id: "one" }, { plan_id: "two" }] });
        assert.equal(notifications.length, 1);
      });
    }
  }

  test(`no log results are invented before a successful snapshot (${language})`, async () => {
    const { element, refresh, changeLanguage, notifications } = await dashboard(null, language);
    const untouched = element("runtime-logs").innerHTML;
    changeLanguage(next);
    assert.equal(element("runtime-logs").innerHTML, untouched);
    await new Promise(setImmediate);
    assert.equal(element("runtime-logs").innerHTML, untouched);
    assert.match(element("last-updated").textContent, /--/);
    await refresh({ ...initial, recent_logs: [] });
    assert.match(element("runtime-logs").innerHTML, new RegExp(empty[next]));
    assert.deepEqual(notifications, []);
  });
}

test("only successful snapshots establish or clear the baseline", async () => {
  const { element, notifications, refresh } = await dashboard(null);
  assert.match(element("last-updated").textContent, /--/);
  await refresh(initial);
  assert.deepEqual(notifications, []);
  await refresh({ pending_confirmations: [], open_conflicts: [] });
  assert.equal(element("pending-badge").textContent, "0");
  assert.equal(element("conflict-badge").textContent, "0");
  await refresh(initial);
  assert.deepEqual(notifications, ["1 new plans waiting", "1 new conflicts detected"]);
});
