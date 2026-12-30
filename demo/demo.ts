import { randomBytes } from "node:crypto";
import { STATUS_CODES } from "node:http";
import { join } from "node:path";
import express, { Router } from "express";
import type { Retry } from "../src/forwarder.ts";
import type { Order } from "../src/order.ts";
import { listen, type Ports, type Relay, startRelay } from "../src/relay.ts";
import { sign } from "../src/signature.ts";

/** Short waits, so that a visitor can watch. An order is given up after about half a minute. */
export const DEMO_RETRY: Retry = { firstWait: 1000, longestWait: 4000, attempts: 10 };

const CUSTOMERS = [
  ["Maya", "Lindqvist"],
  ["Tomas", "Okafor"],
  ["Priya", "Castellan"],
  ["Jonas", "Whitfield"],
  ["Aiko", "Moreau"],
  ["Elena", "Farrow"],
];
const TOTALS = ["48.00", "129.50", "16.90", "74.25", "310.00"];

/**
 * Runs the relay between a made-up shop, sheet and chat. The relay is the real one and cannot tell:
 * everything goes over HTTP, through the same doors a real shop would use.
 */
export async function startDemo(ports: Ports): Promise<Relay> {
  const secret = randomBytes(32).toString("hex");
  let sheetIsOnline = true;
  const rows = new Map<string, Order>(); // one row per order ID, so a repeated order replaces itself
  const messages: Order[] = [];

  const outside = express();
  outside.use(express.json());
  outside.post("/sheet", (request, response) => {
    if (sheetIsOnline) rows.set(request.body.id, request.body);
    response.sendStatus(sheetIsOnline ? 200 : 503);
  });
  outside.get("/sheet", (_request, response) => {
    response.sendStatus(sheetIsOnline ? 200 : 503);
  });
  outside.post("/chat", (request, response) => {
    messages.push(request.body);
    response.sendStatus(200);
  });
  const { server, address } = await listen(outside, 0, "127.0.0.1");

  function makeOrder(number: number) {
    const [first_name, last_name] = CUSTOMERS[number % CUSTOMERS.length]!;
    return {
      id: 5_600_000_000_000 + number,
      name: `#${number}`,
      customer: { first_name, last_name },
      total_price: TOTALS[number % TOTALS.length],
      currency: "USD",
      created_at: new Date().toISOString(),
    };
  }

  async function sendFromShop(body: string, signature: string) {
    const reply = await fetch(`${relay.webhook}/webhooks/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Topic": "orders/create", "X-Shopify-Hmac-Sha256": signature },
      body,
    });
    return { status: reply.status, answer: await reply.text() };
  }

  const router = Router();
  router.use(express.static(join(import.meta.dirname, "web")));

  let lastNumber = 1000;
  router.post("/demo/orders/:kind", async (request, response) => {
    const { kind } = request.params;
    const isFake = kind === "fake";
    const order = makeOrder(isFake ? 9999 : ++lastNumber);
    const body = JSON.stringify(order);
    const signature = sign(Buffer.from(body), isFake ? "a wrong guess" : secret);
    const copies = kind === "twice" ? 2 : 1;
    const replies = await Promise.all(Array.from({ length: copies }, () => sendFromShop(body, signature)));
    response.json({ id: String(order.id), name: order.name, replies });
  });

  router.post("/demo/sheet/:state", async (request, response) => {
    sheetIsOnline = request.params.state === "online";
    const changedAt = new Date().toISOString();
    const { status } = await fetch(`${address}/sheet`);
    response.json({ answer: `${status} ${STATUS_CODES[status]}`, changedAt });
  });

  router.get("/demo/state", (_request, response) => {
    response.json({ sheetIsOnline, rows: [...rows.values()], messages });
  });

  const relay = await startRelay(
    {
      ...ports,
      secret,
      destinations: [
        { name: "sheet", url: `${address}/sheet` },
        { name: "chat", url: `${address}/chat` },
      ],
      database: ":memory:",
      retry: DEMO_RETRY,
    },
    router,
  );

  async function stop(): Promise<void> {
    await relay.stop();
    server.close();
    server.closeAllConnections();
  }
  return { ...relay, stop };
}
