import assert from "node:assert/strict";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { sign } from "../src/signature.ts";
import { Store } from "../src/store.ts";
import { createWebhook } from "../src/webhook.ts";
import { listen, orderJson, query, SECRET, send, temporaryDatabase } from "./helpers.ts";

async function startWebhook(t: TestContext, destinations = ["sheet", "chat"]) {
  const path = temporaryDatabase();
  const store = new Store(path);
  t.after(() => store.close());
  const address = await listen(t, createWebhook(store, SECRET, destinations));
  return { path, address, saved: () => query(path, "SELECT * FROM orders"), deliveries: () => query(path, "SELECT * FROM deliveries") };
}

test("saves one order when 30 copies arrive at once", async (t) => {
  const { address, saved, deliveries } = await startWebhook(t);
  const replies = await Promise.all(Array.from({ length: 30 }, () => send(address, orderJson())));
  assert.ok(replies.every((reply) => reply.status === 200));
  const answers = await Promise.all(replies.map((reply) => reply.text()));
  assert.equal(answers.filter((answer) => answer === "accepted").length, 1);
  assert.equal(answers.filter((answer) => answer === "duplicate").length, 29);
  assert.equal(saved().length, 1);
  assert.deepEqual(deliveries().map((row) => row.destination), ["sheet", "chat"]);
});

test("lets the database itself refuse a second order with the same ID", async (t) => {
  const { path, address } = await startWebhook(t);
  await send(address, orderJson());
  const other = new DatabaseSync(path);
  t.after(() => other.close());
  assert.throws(() => other.exec("INSERT INTO orders VALUES ('1001', '{}', 0)"), /UNIQUE constraint failed: orders.id/);
  assert.throws(() => other.exec("INSERT INTO deliveries (order_id, destination, due_at) VALUES ('1001', 'chat', 0)"), /UNIQUE/);
});

test("still sees a duplicate when the webhook ID changes", async (t) => {
  const { address, saved } = await startWebhook(t);
  const first = await send(address, orderJson(), { "X-Shopify-Webhook-Id": "first" });
  const second = await send(address, orderJson(), { "X-Shopify-Webhook-Id": "second" });
  assert.deepEqual([await first.text(), await second.text()], ["accepted", "duplicate"]);
  assert.equal(saved().length, 1);
});

test("refuses every signature that does not belong to the body, and logs nothing", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const { address, saved } = await startWebhook(t);
  const body = orderJson();
  const right = sign(Buffer.from(body), SECRET);
  const wrong = {
    empty: "",
    "not base64": "hello",
    "another secret": sign(Buffer.from(body), "another-secret"),
    "an empty secret": sign(Buffer.from(body), ""),
    "another body": sign(Buffer.from(orderJson({ total_price: "0.01" })), SECRET),
    "one letter changed": (right.startsWith("A") ? "B" : "A") + right.slice(1),
    "cut short": right.slice(0, -1),
    "sent twice": `${right}, ${right}`,
  };
  for (const [name, signature] of Object.entries(wrong)) {
    const reply = await send(address, body, { "X-Shopify-Hmac-Sha256": signature });
    assert.equal(reply.status, 401, name);
  }
  const unsigned = await fetch(`${address}/webhooks/orders`, { method: "POST", body });
  assert.equal(unsigned.status, 401, "no signature");
  assert.equal(saved().length, 0);
  assert.equal(log.mock.callCount(), 0, "strangers must not be able to fill the log");
});

test("accepts a signature made by openssl, over a body that would change if it were rewritten", async (t) => {
  // printf '%s' "$body" | openssl dgst -sha256 -hmac 'test-secret' -binary | base64
  const fromOpenssl = "IAuiryfRVjorTCcb2L+t7HoPtq9IOPRZIFFJxAl187s=";
  const body = String.raw`{"id": 820982911946154508, "name":"#9999","customer":null,"total_price":"409.94","currency":"USD","created_at":"2021-12-31T19:00:00-05:00","order_status_url":"https:\/\/shop.example\/1"}`;
  const { address, saved } = await startWebhook(t);
  const reply = await send(address, body, { "X-Shopify-Hmac-Sha256": fromOpenssl });
  assert.deepEqual([reply.status, await reply.text()], [200, "accepted"]);
  assert.equal(saved()[0]?.id, "820982911946154508");
});

test("answers 422 to anything that is not a complete order, logs no part of it, and keeps running", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const { address, saved } = await startWebhook(t);
  const bodies = ["", "null", "[]", "[null]", "42", '"text"', "{}", "{", '{"id":', "\u0000", orderJson().slice(0, -1)];
  for (const field of ["id", "name", "total_price", "currency", "created_at"]) {
    for (const value of [undefined, null, "", " ", {}]) bodies.push(orderJson({ [field]: value }));
  }
  for (const id of [true, [1001], "two words", "line\nbreak", "เลข"]) bodies.push(orderJson({ id }));
  for (const body of bodies) assert.equal((await send(address, body)).status, 422, body);
  assert.equal(saved().length, 0);
  assert.deepEqual(new Set(log.mock.calls.map((call) => call.arguments.join(" "))), new Set(["Webhook: refused an order that is not complete"]));
  assert.equal(await (await send(address, orderJson())).text(), "accepted");
});

test("tells apart long order IDs that JavaScript would round to the same value", async (t) => {
  const { address, saved } = await startWebhook(t);
  const ids = ["820982911946154508", "820982911946154509"];
  assert.equal(Number(ids[0]), Number(ids[1]));
  for (const id of ids) {
    const reply = await send(address, orderJson().replace('"id":1001', `"id":${id}`));
    assert.equal(await reply.text(), "accepted");
  }
  assert.deepEqual(saved().map((row) => row.id), ids);
});

test("reads an order ID as text, so the change in Shopify's API version 2027-04 is safe", async (t) => {
  const { address, saved } = await startWebhook(t);
  const answers = [];
  for (const id of [5600000001001, "5600000001001", "b7-Xy_9"]) answers.push(await (await send(address, orderJson({ id }))).text());
  assert.deepEqual(answers, ["accepted", "duplicate", "accepted"]);
  assert.deepEqual(saved().map((row) => row.id), ["5600000001001", "b7-Xy_9"]);
});

test("keeps only the fields it passes on, with the total exactly as sent", async (t) => {
  const { address, saved } = await startWebhook(t);
  await send(address, orderJson({ total_price: "1250.50", email: "private@example.com", note: "private" }));
  await send(address, orderJson({ id: 1002, name: "#1002", customer: null }));
  await send(address, orderJson({ id: 1003, name: "#1003", customer: { first_name: " ", last_name: null } }));
  const orders = saved().map((row) => JSON.parse(row.body as string));
  assert.deepEqual(orders[0], {
    id: "1001",
    name: "#1001",
    customer: "Test Person",
    total: "1250.50",
    currency: "USD",
    orderedAt: "2026-03-14T10:00:00+07:00",
  });
  assert.deepEqual(orders.slice(1).map((order) => order.customer), ["Guest", "Guest"]);
});

test("ignores other topics, but checks the signature first", async (t) => {
  const { address, saved } = await startWebhook(t);
  const other = { "X-Shopify-Topic": "orders/updated" };
  const reply = await send(address, orderJson(), other);
  assert.deepEqual([reply.status, await reply.text()], [200, "ignored"]);
  assert.equal((await send(address, orderJson(), { ...other, "X-Shopify-Hmac-Sha256": "wrong" })).status, 401);
  assert.equal(saved().length, 0);
});

test("refuses a body over 2 MB, a packed body and a request with no body", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const { address } = await startWebhook(t);
  assert.equal((await send(address, orderJson({ note: "x".repeat(2 * 1024 * 1024 - orderJson({ note: "" }).length) }))).status, 200);
  assert.equal((await send(address, Buffer.alloc(2 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await send(address, orderJson(), { "Content-Encoding": "gzip" })).status, 415);
  const status = await new Promise((resolve, reject) => {
    const empty = request(`${address}/webhooks/orders`, { method: "POST" }, (reply) => resolve(reply.statusCode));
    empty.removeHeader("Transfer-Encoding");
    empty.removeHeader("Content-Length");
    empty.on("error", reject).end();
  });
  assert.equal(status, 401);
  assert.equal(log.mock.callCount(), 0, "strangers must not be able to fill the log");
});

test("saves an order with all its deliveries or not at all", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const destinations = ["sheet", "sheet"]; // the second one breaks a rule of the table halfway through saving
  const { address, saved, deliveries } = await startWebhook(t, destinations);
  const reply = await send(address, orderJson());
  assert.deepEqual([reply.status, await reply.text()], [500, "not saved, please send it again"]);
  assert.equal(saved().length, 0);
  assert.equal(deliveries().length, 0);
  const reason = "Webhook: UNIQUE constraint failed: deliveries.order_id, deliveries.destination";
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[reason]], "the log must hold the reason and nothing else");

  destinations.pop();
  assert.equal(await (await send(address, orderJson())).text(), "accepted", "one failure must not block the next save");
});
