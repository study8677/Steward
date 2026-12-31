const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");

async function loadDashboard(ingestImpl) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const el = {
        value: "",
        textContent: "",
        disabled: false,
        style: {},
        handlers: {},
        addEventListener(event, handler) {
          this.handlers[event] = handler;
        },
        setAttribute() {},
        querySelector: element,
        querySelectorAll: () => [],
        requestSubmit() {
          const ev = { preventDefault() {} };
          return this.handlers.submit?.(ev);
        },
        reset() {
          element("event-input").value = "";
        },
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }

  class Notification {
    static permission = "denied";
  }

  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en" },
    window: { Notification, setTimeout: () => 1 },
    Notification,
    setInterval() {},
    Date: class {
      toLocaleTimeString() {
        return "12:00";
      }
    },
    fetch(url, init) {
      if (url === "/api/v1/events/ingest-nl") {
        return ingestImpl(url, init);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ pending_confirmations: [], open_conflicts: [] }),
      });
    },
  });

  vm.runInContext(source, context);
  await new Promise(setImmediate);

  const input = element("event-input");
  const form = element("event-form");
  const submitBtn = form.querySelector("button[type='submit']");

  return { input, form, submitBtn, element };
}

const flush = () => new Promise(setImmediate);

test("pending draft deduplicates repeated submissions, guards IME/Shift+Enter, allows retry and next task", async () => {
  const pendingCalls = [];
  const { input, form, submitBtn } = await loadDashboard(
    () =>
      new Promise((resolve, reject) => {
        pendingCalls.push({ resolve, reject });
      }),
  );

  input.value = "Deploy staging";

  // 1. IME composition Enter and Shift+Enter must not submit.
  let imePrevented = false;
  input.handlers.keydown({
    key: "Enter",
    shiftKey: false,
    isComposing: true,
    keyCode: 229,
    preventDefault() {
      imePrevented = true;
    },
  });
  assert.equal(imePrevented, false);
  assert.equal(pendingCalls.length, 0);

  let legacyImePrevented = false;
  input.handlers.keydown({
    key: "Enter",
    shiftKey: false,
    isComposing: false,
    keyCode: 229,
    preventDefault() {
      legacyImePrevented = true;
    },
  });
  assert.equal(legacyImePrevented, false);
  assert.equal(pendingCalls.length, 0);

  let shiftPrevented = false;
  input.handlers.keydown({
    key: "Enter",
    shiftKey: true,
    isComposing: false,
    keyCode: 13,
    preventDefault() {
      shiftPrevented = true;
    },
  });
  assert.equal(shiftPrevented, false);
  assert.equal(pendingCalls.length, 0);

  // 2. Repeated Enter / form submit while pending sends only one request.
  input.handlers.keydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  input.handlers.keydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  form.handlers.submit({ preventDefault() {} });
  assert.equal(pendingCalls.length, 1);
  assert.equal(submitBtn.disabled, true);

  // 3. Failure keeps the draft and allows an explicit retry.
  pendingCalls[0].reject(new Error("network failure"));
  await flush();
  await flush();
  assert.equal(submitBtn.disabled, false);
  assert.equal(input.value, "Deploy staging");

  input.handlers.keydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(pendingCalls.length, 2);

  // 4. Success clears the draft and allows submitting a new task.
  pendingCalls[1].resolve({ ok: true, json: async () => ({ plan_id: "plan-1" }) });
  await flush();
  await flush();
  assert.equal(submitBtn.disabled, false);
  assert.equal(input.value, "");

  input.value = "Next task";
  input.handlers.keydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(pendingCalls.length, 3);
  pendingCalls[2].resolve({ ok: true, json: async () => ({ plan_id: "plan-2" }) });
  await flush();
  await flush();
  assert.equal(input.value, "");
});
