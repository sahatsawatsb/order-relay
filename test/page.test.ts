import assert from "node:assert/strict";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { test, type TestContext } from "node:test";
import { type Settings, startRelay } from "../src/relay.ts";
import { Store } from "../src/store.ts";
import { orderJson, PATIENT, SECRET, send, startDestination, temporaryDatabase } from "./helpers.ts";

async function start(t: TestContext, changes: Partial<Settings> = {}) {
  const sheet = await startDestination(t);
  const relay = await startRelay({
    secret: SECRET,
    destinations: [{ name: "sheet", url: sheet.url }],
    database: temporaryDatabase(),
    retry: { firstWait: 20, longestWait: 100, attempts: 2 },
    pagePort: 0,
    webhookPort: 0,
    webhookHost: "127.0.0.1",
    ...changes,
  });
  t.after(relay.stop);
  const orders = async () => (await fetch(`${relay.page}/api/orders`)).json();
  return { sheet, relay, orders };
}

/** Like fetch, but able to send the headers that a browser would not let a page change. */
function statusOf(address: string, headers: Record<string, string>, method = "GET"): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request(address, { method, headers }, (response) => resolve(response.resume().statusCode)).on("error", reject).end();
  });
}

test("shows orders with their deliveries, newest first", async (t) => {
  const { relay, orders } = await start(t);
  await send(relay.webhook, orderJson({ id: 1, name: "#1" }));
  await send(relay.webhook, orderJson({ id: 2, name: "#2", customer: { first_name: "<b>Bold</b>" } }));
  await t.waitFor(async () => {
    const list = await orders();
    assert.deepEqual(list.map((order: { name: string }) => order.name), ["#2", "#1"]);
    assert.equal(list[0].customer, "<b>Bold</b>");
    assert.deepEqual(list[0].deliveries, [{ id: 2, destination: "sheet", status: "sent", attempts: 1, lastError: null }]);
  }, PATIENT);
});

test("keeps an old order in the list for as long as it has not arrived", async (t) => {
  const { sheet, relay, orders } = await start(t);
  sheet.answer = (response) => void response.sendStatus(500);
  await send(relay.webhook, orderJson({ id: 1, name: "#1" }));
  await t.waitFor(async () => assert.equal((await orders())[0].deliveries[0].status, "failed"), PATIENT);

  sheet.answer = (response) => void response.sendStatus(200);
  for (let id = 2; id <= 120; id++) await send(relay.webhook, orderJson({ id, name: `#${id}` }));
  await t.waitFor(() => assert.equal(sheet.received.length, 119), PATIENT);
  const list = await orders();
  assert.equal(list.length, 101);
  assert.equal(list.at(-1).name, "#1");

  const retry = `${relay.page}/api/deliveries/${list.at(-1).deliveries[0].id}/retry`;
  const press = async () => (await fetch(retry, { method: "POST" })).json();
  assert.deepEqual(await press(), { queued: true });
  await t.waitFor(async () => assert.equal((await orders()).length, 100), PATIENT);
  assert.deepEqual(await press(), { queued: false }, "it has arrived, so there is nothing to try again");
});

test("shows a limited number of orders, however many are stuck", (t) => {
  const store = new Store(temporaryDatabase());
  t.after(() => store.close());
  const order = { customer: "Test Person", total: "25.00", currency: "USD", orderedAt: "2026-03-14T10:00:00+07:00" };
  for (let id = 1; id <= 250; id++) store.add({ id: String(id), name: `#${id}`, ...order }, ["sheet"]);
  const ids = store.list().map(({ id }) => Number(id));
  assert.deepEqual([ids.length, ids[0], ids[99], ids[100], ids[199]], [200, 250, 151, 100, 1]);
});

test("answers this computer only, and not on behalf of another website", async (t) => {
  const { relay } = await start(t, { webhookHost: "localhost" });
  assert.match(relay.webhook, /^http:\/\/localhost:/);
  assert.match(relay.page, /^http:\/\/127\.0\.0\.1:/, "WEBHOOK_HOST must not open the page as well");
  const { port } = new URL(relay.page);
  assert.equal(await statusOf(relay.page, { Host: `localhost:${port}` }), 200);
  const { headers } = await fetch(relay.page);
  assert.equal(headers.get("Content-Security-Policy"), "frame-ancestors 'none'", "no website may show the page in a frame");
  assert.equal(await statusOf(`${relay.page}/api/orders`, { Host: "localhost.shop.example" }), 403);
  const retry = `${relay.page}/api/deliveries/1/retry`;
  for (const Origin of ["https://shop.example", "http://127.0.0.1:1", "null"]) {
    assert.equal(await statusOf(retry, { Origin }, "POST"), 403, Origin);
  }
  assert.equal(await statusOf(retry, {}, "GET"), 404, "a link or a picture on another website sends no Origin");
  assert.equal(await statusOf(retry, { Origin: relay.page }, "POST"), 200);

  const outside = Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal);
  if (!outside) return t.diagnostic("no network here, so the other address could not be tried");
  await assert.rejects(statusOf(`http://${outside.address}:${port}`, {}), { code: "ECONNREFUSED" });
});

test("does not offer orders or the page on the webhook port", async (t) => {
  const { relay } = await start(t);
  for (const path of ["/", "/api/orders", "/index.html"]) assert.equal((await fetch(relay.webhook + path)).status, 404);
});
