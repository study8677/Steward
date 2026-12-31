const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../src/steward/ui/static/dashboard.js"), "utf8");
const tick = () => new Promise(setImmediate);
const snapshot = (id) => ({ pending_confirmations: [{ plan_id: id }], open_conflicts: [] });
const response = (data) => ({ ok: true, json: async () => data });

async function dashboard() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", value: "", style: {}, addEventListener() {},
        setAttribute() {}, querySelector: element, querySelectorAll: () => [], reset() {},
      });
    }
    return elements.get(id);
  }
  const requests = [];
  let initial = true;
  let posts = 0;
  const context = vm.createContext({
    document: { documentElement: {}, getElementById: element, querySelector: element, addEventListener() {} },
    localStorage: { getItem: () => "en" },
    window: { setTimeout() {} }, setInterval() {}, console,
    fetch(url) {
      if (url === "/api/v1/events/ingest-nl") {
        posts++;
        return Promise.resolve(response({ plan_id: "new" }));
      }
      if (url !== "/api/v1/dashboard/snapshot") return Promise.resolve(response({}));
      if (initial) {
        initial = false;
        return Promise.resolve(response(snapshot("old")));
      }
      return new Promise((resolve) => requests.push(resolve));
    },
  });
  vm.runInContext(source, context);
  await tick();
  return {
    context, element, requests, posts: () => posts,
    submit() {
      element("event-input").value = "test event";
      return context.submitEvent({ preventDefault() {} });
    },
  };
}

test("a successful submission refreshes after an older snapshot", async () => {
  const { context, element, requests, posts, submit } = await dashboard();
  const polling = context.refreshAll();
  await tick();
  assert.equal(requests.length, 1);
  await submit();
  requests[0](response(snapshot("old")));
  await tick();
  assert.equal(requests.length, 2);
  requests[1](response(snapshot("new")));
  await polling;
  await tick();
  assert.match(element("pending-list").innerHTML, /Plan new/);
  assert.equal(posts(), 1);
});

test("polls deduplicate and repeated submissions need only one follow-up", async () => {
  const { context, requests, posts, submit } = await dashboard();
  const polling = context.refreshAll();
  await tick();
  await context.refreshAll();
  await submit();
  await submit();
  requests[0](response(snapshot("old")));
  await tick();
  assert.equal(requests.length, 2);
  requests[1](response(snapshot("new")));
  await polling;
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(posts(), 2);
});

test("a failed follow-up retains the last snapshot and accepted submission", async () => {
  const { context, element, requests, submit } = await dashboard();
  const polling = context.refreshAll();
  await tick();
  await submit();
  requests[0](response(snapshot("old")));
  await tick();
  assert.equal(requests.length, 2);
  requests[1]({ ok: false, status: 503 });
  await polling;
  await tick();
  assert.match(element("pending-list").innerHTML, /Plan old/);
  assert.match(element("event-result").textContent, /new/);
});

test("a submission without an overlapping refresh makes one snapshot request", async () => {
  const { requests, posts, submit } = await dashboard();
  const submitted = submit();
  await tick();
  assert.equal(requests.length, 1);
  requests[0](response(snapshot("new")));
  await submitted;
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(posts(), 1);
});
