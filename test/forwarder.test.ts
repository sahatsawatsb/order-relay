import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { type Destination, RETRY, type Retry, startForwarder, waitAfter } from "../src/forwarder.ts";
import { Store } from "../src/store.ts";
import { createWebhook } from "../src/webhook.ts";
import { listen, orderJson, PATIENT, query, SECRET, send, startDestination, temporaryDatabase } from "./helpers.ts";

const QUICK: Retry = { firstWait: 20, longestWait: 100, attempts: 1000 };

async function startRelay(t: TestContext, destinations: Destination[], retry = QUICK) {
  const path = temporaryDatabase();
  const store = new Store(path);
  const address = await listen(t, createWebhook(store, SECRET, destinations.map(({ name }) => name)));
  const stopForwarder = startForwarder(store, destinations, retry);
  t.after(async () => {
    await stopForwarder();
    store.close();
  });
  // The first order's delivery to this destination.
  const delivery = (destination: string) =>
    query(path, `SELECT * FROM deliveries WHERE destination = '${destination}' ORDER BY id`)[0];
  return { path, store, address, delivery };
}

async function sendOrders(address: string, ids: number[]): Promise<void> {
  for (const id of ids) assert.equal(await (await send(address, orderJson({ id, name: `#${id}` }))).text(), "accepted");
}

const ids = (destination: { received: { order: { id: string } }[] }) =>
  destination.received.map(({ order }) => Number(order.id)).sort((a, b) => a - b);

test("keeps orders for a destination that is down, while the other gets them all", async (t) => {
  const [sheet, chat] = [await startDestination(t), await startDestination(t)];
  sheet.answer = (response) => void response.sendStatus(503);
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }, { name: "chat", url: chat.url }]);

  await sendOrders(address, [1, 2, 3, 4, 5]);
  await t.waitFor(() => assert.deepEqual(ids(chat), [1, 2, 3, 4, 5]), PATIENT);
  await t.waitFor(() => assert.ok(sheet.attempts.length > 10), PATIENT);
  assert.deepEqual(ids(sheet), []);
  assert.equal(delivery("sheet")?.status, "waiting");
  assert.equal(delivery("sheet")?.last_error, "answered 503 Service Unavailable");

  sheet.answer = (response) => void response.sendStatus(200);
  await t.waitFor(() => assert.deepEqual(ids(sheet), [1, 2, 3, 4, 5]), PATIENT);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "sent"), PATIENT);
  assert.equal(delivery("sheet")?.last_error, null);
  assert.deepEqual(ids(chat), [1, 2, 3, 4, 5]);
});

test("waits 5 seconds at most for an answer, without holding up the other destination", async (t) => {
  const [sheet, chat] = [await startDestination(t), await startDestination(t)];
  sheet.answer = () => {};
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }, { name: "chat", url: chat.url }], RETRY);

  const started = Date.now();
  await sendOrders(address, [1, 2, 3]);
  await t.waitFor(() => assert.deepEqual(ids(chat), [1, 2, 3]), PATIENT);
  assert.equal(delivery("sheet")?.last_error, null, "the chat had to wait for the sheet");
  await t.waitFor(() => assert.equal(delivery("sheet")?.last_error, "no answer within 5 seconds"), PATIENT);
  const took = Date.now() - started;
  assert.ok(took >= 5000 && took < 10_000, `the sheet got ${took} ms instead of 5 seconds`);
  const wait = Number(delivery("sheet")?.due_at) - Date.now();
  assert.ok(wait > 5000 && wait <= 10_000, `the next try is ${wait} ms away instead of 10 seconds`);
});

test("sends the order as JSON with its ID as the Idempotency-Key", async (t) => {
  const sheet = await startDestination(t);
  const { address } = await startRelay(t, [{ name: "sheet", url: sheet.url }]);
  await sendOrders(address, [1001]);
  await t.waitFor(() => assert.equal(sheet.received.length, 1), PATIENT);
  assert.deepEqual(sheet.received[0], {
    address: "/",
    key: "1001",
    order: { id: "1001", name: "#1001", customer: "Test Person", total: "25.00", currency: "USD", orderedAt: "2026-03-14T10:00:00+07:00" },
  });
});

test("counts only 2xx as delivered and does not follow a redirect", async (t) => {
  const [moved, target] = [await startDestination(t), await startDestination(t)];
  moved.answer = (response) => response.redirect(307, target.url);
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: moved.url }]);
  await sendOrders(address, [1]);
  await t.waitFor(() => assert.equal(delivery("sheet")?.last_error, "answered 307 Temporary Redirect"), PATIENT);
  assert.equal(target.attempts.length, 0);
  moved.answer = (response) => void response.sendStatus(204);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "sent"), PATIENT);
});

test("counts a 200 as delivered even if the rest of the answer never arrives", async (t) => {
  const sheet = await startDestination(t);
  sheet.answer = (response) => void response.status(200).write("still talking");
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }]);
  await sendOrders(address, [1]);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "sent"), PATIENT);
  assert.equal(sheet.attempts.length, 1);
});

test("gives up after the last attempt, keeps the reason, and Try again starts from zero", async (t) => {
  const sheet = await startDestination(t);
  sheet.answer = (response) => void response.sendStatus(sheet.attempts.length % 3 === 0 ? 500 : 404); // 404, 404, 500
  const { store, address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }], { ...QUICK, attempts: 3 });
  await sendOrders(address, [1]);
  const id = Number(delivery("sheet")?.id);
  assert.equal(store.tryAgain(id), false, "Try again must do nothing while an order is waiting");

  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "failed"), PATIENT);
  assert.equal(delivery("sheet")?.attempts, 3);
  assert.equal(delivery("sheet")?.last_error, "answered 500 Internal Server Error");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(sheet.attempts.length, 3, "a failed delivery must be left alone");

  assert.equal(store.tryAgain(id), true);
  const { status, attempts, last_error } = delivery("sheet")!;
  assert.deepEqual({ status, attempts, last_error }, { status: "waiting", attempts: 0, last_error: null });
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "failed"), PATIENT);
  assert.equal(sheet.attempts.length, 6, "Try again must give a full set of attempts");

  sheet.answer = (response) => void response.sendStatus(200);
  assert.equal(store.tryAgain(id), true);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "sent"), PATIENT);
  assert.equal(delivery("sheet")?.attempts, 1);
  assert.equal(store.tryAgain(id), false, "Try again must not send a delivered order twice");
});

test("doubles the wait after each failure, up to the longest wait", async (t) => {
  const seconds = Array.from({ length: RETRY.attempts - 1 }, (_, index) => waitAfter(index + 1, RETRY) / 1000);
  assert.deepEqual(seconds, [10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600, 3600, 3600, 3600, 3600]);

  const sheet = await startDestination(t);
  sheet.answer = (response) => void response.sendStatus(500);
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }], { firstWait: 200, longestWait: 400, attempts: 4 });
  await sendOrders(address, [1]);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "failed"), PATIENT);
  const waits = sheet.attempts.slice(1).map((time, index) => time - sheet.attempts[index]!);
  assert.equal(waits.length, 3);
  [200, 400, 400].forEach((planned, index) => assert.ok(waits[index]! >= planned, `waited ${waits[index]} ms instead of ${planned}`));
});

for (const [uses, lock] of [["writes to", "BEGIN IMMEDIATE"], ["reads", "BEGIN; SELECT * FROM orders"]] as const) {
  test(`sends nothing while another program ${uses} the database, and carries on afterwards`, async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const sheet = await startDestination(t);
    const { path, address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }]);
    const other = new DatabaseSync(path);
    t.after(() => other.close());
    sheet.answer = (response) => {
      other.exec(lock); // while the order is on its way
      response.sendStatus(200);
    };
    await sendOrders(address, [1]);
    await t.waitFor(() => assert.ok(log.mock.callCount() >= 2), PATIENT);
    assert.deepEqual(log.mock.calls[0]?.arguments, ["Cannot send to sheet right now: database is locked"]);
    assert.equal(sheet.attempts.length, 1);

    sheet.answer = (response) => void response.sendStatus(200);
    other.exec("ROLLBACK");
    await t.waitFor(() => assert.equal(delivery("sheet")?.status, "sent"), PATIENT);
    assert.equal(sheet.attempts.length, 2, "the first result could not be saved, so the order goes out once more");
  });
}

test("stops after the last attempt even if no result can be saved", async (t) => {
  t.mock.method(console, "error", () => {});
  const sheet = await startDestination(t);
  const { store, address, delivery } = await startRelay(t, [{ name: "sheet", url: sheet.url }], { ...QUICK, attempts: 2 });
  t.mock.method(store, "markSent", () => {
    throw new Error("database or disk is full");
  });
  await sendOrders(address, [1]);
  await t.waitFor(() => assert.equal(delivery("sheet")?.status, "failed"), PATIENT);
  assert.equal(delivery("sheet")?.last_error, "it may have arrived, but the result could not be saved");
  assert.equal(sheet.attempts.length, 2);
});

test("never shows the address of a destination in an error", async (t) => {
  // Nothing listens on port 2, so this needs no name server.
  const { address, delivery } = await startRelay(t, [{ name: "sheet", url: "http://127.0.0.1:2/secret-path" }]);
  await sendOrders(address, [1]);
  await t.waitFor(() => assert.equal(delivery("sheet")?.last_error, "connection failed (ECONNREFUSED)"), PATIENT);
});
