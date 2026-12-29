import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import express, { type Express, type Response as ExpressResponse } from "express";
import { sign } from "../src/signature.ts";

export const SECRET = "test-secret";

/** How long waitFor may take. A test that passes never needs this much, even on a slow computer. */
export const PATIENT = { timeout: 30_000, interval: 10 };

// One folder per test file, removed at the very end, when nothing uses the databases any more.
const folder = mkdtempSync(join(tmpdir(), "order-relay-"));
process.on("exit", () => rmSync(folder, { recursive: true }));

let databases = 0;

export function temporaryDatabase(): string {
  return join(folder, `${++databases}.db`);
}

/** Reads the file directly, so a test does not rely on the code it is checking. */
export function query(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Runs the real program in the temporary folder with only these settings, and collects what it prints. */
export function run(t: TestContext, settings: Record<string, string> = {}) {
  const program = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts")], {
    cwd: folder,
    env: { PAGE_PORT: "0", WEBHOOK_PORT: "0", ...settings },
  });
  const started = { program, output: "", stopped: once(program, "close") };
  program.stdout.on("data", (text) => (started.output += text));
  program.stderr.on("data", (text) => (started.output += text));
  t.after(() => {
    program.kill("SIGKILL");
    return started.stopped;
  });
  return started;
}

/** Starts a real server on a free port and returns its address. */
export async function listen(t: TestContext, app: Express): Promise<string> {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export function orderJson(changes: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 1001,
    name: "#1001",
    customer: { first_name: "Test", last_name: "Person" },
    total_price: "25.00",
    currency: "USD",
    created_at: "2026-03-14T10:00:00+07:00",
    ...changes,
  });
}

/** Sends a body to the webhook, correctly signed unless the headers say otherwise. */
export function send(address: string, body: string | Buffer<ArrayBuffer>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${address}/webhooks/orders`, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Topic": "orders/create",
      "X-Shopify-Hmac-Sha256": sign(Buffer.from(body), SECRET),
      ...headers,
    },
  });
}

/** A real server that plays a destination. Change "answer" to break it. */
export async function startDestination(t: TestContext) {
  const destination = {
    url: "",
    attempts: [] as number[], // when each request arrived
    received: [] as { address: string; key: string | undefined; order: { id: string; name: string } }[],
    answer: (response: ExpressResponse): void => void response.sendStatus(200),
  };
  const app = express();
  app.post("/", express.json(), (request, response) => {
    destination.attempts.push(Date.now());
    response.on("finish", () => {
      if (response.statusCode !== 200) return;
      destination.received.push({ address: request.originalUrl, key: request.get("Idempotency-Key"), order: request.body });
    });
    destination.answer(response);
  });
  destination.url = await listen(t, app);
  return destination;
}
