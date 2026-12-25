const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");

async function loadDashboard() {
  const elements = new Map();
  let submitCount = 0;

  function element(id) {
    if (!elements.has(id)) {
      const el = {
        id,
        value: "",
        textContent: "",
        style: {},
        scrollHeight: 24,
        listeners: new Map(),
        addEventListener(event, handler) {
          this.listeners.set(event, handler);
        },
        setAttribute() {},
        querySelector: element,
        querySelectorAll: () => [],
      };
      if (id === "event-form") {
        el.requestSubmit = () => {
          submitCount += 1;
        };
      }
      elements.set(id, el);
    }
    return elements.get(id);
  }

  const context = vm.createContext({
    document: {
      documentElement: {},
      getElementById: element,
      querySelector: element,
      addEventListener() {},
    },
    localStorage: { getItem: () => "en" },
    window: { setTimeout },
    setInterval() {},
    Date: class {
      toLocaleTimeString() {
        return "12:00";
      }
    },
    async fetch() {
      return { ok: true, json: () => ({ pending_confirmations: [], open_conflicts: [] }) };
    },
  });

  vm.runInContext(source, context);
  await new Promise(setImmediate);

  const input = element("event-input");
  const keydown = input.listeners.get("keydown");
  assert.equal(typeof keydown, "function");

  function dispatchKeydown(overrides) {
    let prevented = false;
    const event = {
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault() {
        prevented = true;
      },
      ...overrides,
    };
    keydown(event);
    return { prevented, submitCount };
  }

  return { input, dispatchKeydown, getSubmitCount: () => submitCount };
}

test("Enter during IME composition (isComposing or keyCode 229) does not submit or preventDefault", async () => {
  const { input, dispatchKeydown } = await loadDashboard();
  input.value = "安排明天会议";

  const composing = dispatchKeydown({ key: "Enter", isComposing: true, keyCode: 13 });
  assert.equal(composing.prevented, false);
  assert.equal(composing.submitCount, 0);

  const legacyIme = dispatchKeydown({ key: "Enter", isComposing: false, keyCode: 229 });
  assert.equal(legacyIme.prevented, false);
  assert.equal(legacyIme.submitCount, 0);

  // Once composition finishes, ordinary Enter submits once.
  const finished = dispatchKeydown({ key: "Enter", isComposing: false, keyCode: 13 });
  assert.equal(finished.prevented, true);
  assert.equal(finished.submitCount, 1);
});

test("ordinary Enter submits non-empty draft once and skips empty/whitespace drafts", async () => {
  const { input, dispatchKeydown } = await loadDashboard();

  input.value = "   ";
  const empty = dispatchKeydown({ key: "Enter" });
  assert.equal(empty.prevented, true);
  assert.equal(empty.submitCount, 0);

  input.value = "Review release checklist";
  const nonEmpty = dispatchKeydown({ key: "Enter" });
  assert.equal(nonEmpty.prevented, true);
  assert.equal(nonEmpty.submitCount, 1);
});

test("Shift+Enter and ordinary keys do not submit or preventDefault", async () => {
  const { input, dispatchKeydown } = await loadDashboard();
  input.value = "Draft task";

  const shiftEnter = dispatchKeydown({ key: "Enter", shiftKey: true });
  assert.equal(shiftEnter.prevented, false);
  assert.equal(shiftEnter.submitCount, 0);

  const letter = dispatchKeydown({ key: "a", keyCode: 65 });
  assert.equal(letter.prevented, false);
  assert.equal(letter.submitCount, 0);
});
