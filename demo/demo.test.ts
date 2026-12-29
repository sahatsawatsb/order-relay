import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { waitAfter } from "../src/forwarder.ts";
import { PATIENT, run } from "../test/helpers.ts";
import { DEMO_RETRY, startDemo } from "./demo.ts";

async function start(t: TestContext) {
  const demo = await startDemo({ pagePort: 0, webhookPort: 0, webhookHost: "127.0.0.1" });
  t.after(demo.stop);
  const get = async (path: string) => (await fetch(demo.page + path)).json();
  const press = async (path: string) => (await fetch(demo.page + path, { method: "POST" })).json();
  const has = (list: { id: string }[], id: string) => list.filter((order) => order.id === id).length;
  return { get, press, has };
}

test("starts the demo when nothing is set, for this computer only, and Ctrl+C stops it", async (t) => {
  const started = run(t);
  await t.waitFor(() => assert.match(started.output, /^Demo: http:\/\/127\.0\.0\.1:\d+\nWebhook: http:\/\/127\.0\.0\.1:\d+\//m), PATIENT);
  assert.equal((await fetch(started.output.match(/http:\S+/)![0])).status, 200, "the page must open at the printed address");
  started.program.kill("SIGINT");
  assert.deepEqual(await started.stopped, [0, null], "Ctrl+C must stop everything");
});

test("an order reaches the list, the sheet and the chat, and a copy or a fake does not", async (t) => {
  const { get, press, has } = await start(t);
  const { id, replies } = await press("/demo/orders/twice");
  assert.deepEqual(replies.map(({ answer }: { answer: string }) => answer).sort(), ["accepted", "duplicate"]);
  const fake = await press("/demo/orders/fake");
  assert.equal(fake.replies[0].status, 401);

  await t.waitFor(async () => {
    const { rows, messages } = await get("/demo/state");
    assert.deepEqual([has(rows, id), has(messages, id)], [1, 1]);
  }, PATIENT);
  assert.deepEqual((await get("/api/orders")).map((order: { id: string }) => order.id), [id]);
  assert.equal((await press("/demo/orders/once")).replies[0].answer, "accepted", "each press must be a new order");
});

test("orders wait while the sheet is offline and arrive when it is back", async (t) => {
  const { get, press, has } = await start(t);
  assert.equal((await press("/demo/sheet/offline")).answer, "503 Service Unavailable");
  const { id } = await press("/demo/orders/once");
  await t.waitFor(async () => {
    const [sheet, chat] = (await get("/api/orders"))[0].deliveries;
    assert.deepEqual([sheet.status, sheet.lastError, chat.status], ["waiting", "answered 503 Service Unavailable", "sent"]);
    assert.ok(sheet.attempts >= 2);
  }, PATIENT);
  assert.equal(has((await get("/demo/state")).rows, id), 0);

  assert.equal((await press("/demo/sheet/online")).answer, "200 OK");
  // A visitor is watching, so it has to arrive within seconds.
  await t.waitFor(async () => assert.equal(has((await get("/demo/state")).rows, id), 1), { ...PATIENT, timeout: 10_000 });
});

test("gives a visitor about half a minute before an order is given up", () => {
  const waits = Array.from({ length: DEMO_RETRY.attempts - 1 }, (_, index) => waitAfter(index + 1, DEMO_RETRY) / 1000);
  assert.deepEqual(waits, [1, 2, 4, 4, 4, 4, 4, 4, 4]);
});
