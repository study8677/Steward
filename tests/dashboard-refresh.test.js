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

async function dashboard(snapshot, settings = {}) {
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
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { notifications.push(body); }
  }
  let time = "12:00";
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en" },
    window: { Notification }, Notification, setInterval() {},
    Date: class { toLocaleTimeString() { return time; } },
    async fetch(url, options = {}) {
      if (url === "/api/v1/briefs/settings") {
        const handler = options.method === "PUT" ? settings.save : settings.load;
        if (handler) return handler(options);
        return { ok: true, json: () => ({ frequency_hours: 4, content_level: "medium" }) };
      }
      if (url !== "/api/v1/dashboard/snapshot") return { ok: true, json: () => ({}) };
      if (typeof snapshot === "function") return snapshot();
      if (snapshot instanceof Error) throw snapshot;
      return snapshot === null ? { ok: false, status: 503 } : { ok: true, json: () => snapshot };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate); // Let the initial refresh finish.
  return {
    element, notifications,
    refreshSettings: () => context.refreshBriefSettings(true),
    edit(id, value) {
      const field = element(id);
      field.value = value;
      field.change?.({ target: field });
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

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settingsReply = (frequency = 8, level = "simple") => ({
  ok: true, json: async () => ({ frequency_hours: frequency, content_level: level }),
});
const frequencyId = "brief-frequency-hours";
const levelId = "brief-content-level";
const statusId = "brief-settings-status";
const saveId = "brief-settings-save-btn";

for (const [name, frequencyEdit, levelEdit] of [
  ["frequency", "12", null], ["content level", null, "rich"],
  ["both fields", "12", "rich"], ["no newer edits", null, null],
]) {
  test(`saving brief settings preserves ${name}`, async () => {
    const pending = deferred();
    const form = await dashboard(initial, { save: () => pending.promise });
    form.edit(frequencyId, "8");
    form.edit(levelId, "simple");
    const saving = form.element(saveId).click();
    assert.equal(form.element(saveId).disabled, true);
    if (frequencyEdit) form.edit(frequencyId, frequencyEdit);
    if (levelEdit) form.edit(levelId, levelEdit);
    pending.resolve(settingsReply(6, "medium"));
    await saving;
    assert.equal(form.element(frequencyId).value, frequencyEdit || "6");
    assert.equal(form.element(levelId).value, levelEdit || "medium");
    assert.equal(form.element(saveId).disabled, false);
    assert.match(form.element(statusId).textContent,
      frequencyEdit || levelEdit ? /unsaved/i : /updated/i);
  });
}

for (const failure of ["http", "network"]) {
  test(`failed brief settings save retains edits after ${failure} failure`, async () => {
    const pending = deferred();
    const form = await dashboard(initial, { save: () => pending.promise });
    form.edit(frequencyId, "8");
    const saving = form.element(saveId).click();
    form.edit(frequencyId, "12");
    form.edit(levelId, "rich");
    if (failure === "http") pending.resolve({ ok: false, status: 503 });
    else pending.reject(new Error("offline"));
    await saving;
    assert.equal(form.element(frequencyId).value, "12");
    assert.equal(form.element(levelId).value, "rich");
    assert.match(form.element(statusId).textContent, /failed/i);
    assert.equal(form.element(saveId).disabled, false);
  });
}

test("brief settings refresh preserves changes before and during its response", async () => {
  const pending = deferred();
  const settings = {};
  const form = await dashboard(initial, settings);
  form.edit(frequencyId, "12");
  settings.load = () => pending.promise;
  const refreshing = form.refreshSettings();
  form.edit(levelId, "rich");
  pending.resolve(settingsReply());
  await refreshing;
  assert.equal(form.element(frequencyId).value, "12");
  assert.equal(form.element(levelId).value, "rich");
  assert.match(form.element(statusId).textContent, /unsaved/i);
});

test("edits during the refresh following a save remain visibly unsaved", async () => {
  const pending = deferred();
  let snapshots = 0;
  const form = await dashboard(() => snapshots++ === 0
    ? { ok: true, json: () => initial } : pending.promise,
  { save: () => settingsReply() });
  form.edit(frequencyId, "8");
  const saving = form.element(saveId).click();
  await new Promise(setImmediate);
  form.edit(levelId, "rich");
  pending.resolve({ ok: true, json: () => initial });
  await saving;
  assert.equal(form.element(levelId).value, "rich");
  assert.match(form.element(statusId).textContent, /unsaved/i);
});

test("returning to a submitted value still preserves the later edit", async () => {
  const pending = deferred();
  const form = await dashboard(initial, { save: () => pending.promise });
  form.edit(frequencyId, "8");
  const saving = form.element(saveId).click();
  form.edit(frequencyId, "12");
  form.edit(frequencyId, "8");
  pending.resolve(settingsReply(6));
  await saving;
  assert.equal(form.element(frequencyId).value, "8");
  assert.match(form.element(statusId).textContent, /unsaved/i);
});

test("a settings load started before saving cannot replace the confirmed save", async () => {
  const pending = deferred();
  const settings = { save: () => settingsReply() };
  const form = await dashboard(initial, settings);
  settings.load = () => pending.promise;
  const loading = form.refreshSettings();
  form.edit(frequencyId, "8");
  form.edit(levelId, "simple");
  await form.element(saveId).click();
  pending.resolve(settingsReply(4, "medium"));
  await loading;
  assert.equal(form.element(frequencyId).value, "8");
  assert.equal(form.element(levelId).value, "simple");
  assert.match(form.element(statusId).textContent, /updated/i);
});

test("a subsequent save confirms the previously unsaved edit", async () => {
  const pending = deferred();
  const settings = { save: () => pending.promise };
  const form = await dashboard(initial, settings);
  form.edit(frequencyId, "8");
  const saving = form.element(saveId).click();
  form.edit(frequencyId, "12");
  pending.resolve(settingsReply());
  await saving;
  settings.save = async (options) => {
    assert.equal(JSON.parse(options.body).frequency_hours, 12);
    return settingsReply(12);
  };
  await form.element(saveId).click();
  assert.equal(form.element(frequencyId).value, "12");
  assert.match(form.element(statusId).textContent, /updated/i);
});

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
