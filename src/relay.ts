import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express, Router } from "express";
import { type Destination, type Retry, startForwarder } from "./forwarder.ts";
import { createPage } from "./page.ts";
import { Store } from "./store.ts";
import { createWebhook } from "./webhook.ts";

export interface Ports {
  pagePort: number;
  webhookPort: number;
  webhookHost: string;
}

export interface Settings extends Ports {
  secret: string;
  destinations: Destination[];
  database: string;
  retry: Retry;
}

export interface Relay {
  page: string; // the addresses
  webhook: string;
  stop: () => Promise<void>; // without cutting off an order that is being sent
}

export async function listen(app: Express, port: number, host: string): Promise<{ server: Server; address: string }> {
  const server = app.listen(port, host);
  await once(server, "listening");
  return { server, address: `http://${host}:${(server.address() as AddressInfo).port}` };
}

/** Puts the parts together. */
export async function startRelay(settings: Settings, demo?: Router): Promise<Relay> {
  const { secret, destinations, database, retry, pagePort, webhookPort, webhookHost } = settings;
  const names = destinations.map(({ name }) => name);
  const store = new Store(database);
  // The page shows customers and has no login, so its address is fixed to this computer.
  const page = await listen(createPage(store, demo), pagePort, "127.0.0.1");
  const webhook = await listen(createWebhook(store, secret, names), webhookPort, webhookHost);
  // Last, so that a second copy of the program fails on a port before it can send anything.
  const stopForwarder = startForwarder(store, destinations, retry);

  async function stop(): Promise<void> {
    // The ports stay taken until the last order is through, so that a new copy cannot send it again.
    await stopForwarder();
    for (const { server } of [page, webhook]) {
      server.close();
      server.closeAllConnections();
    }
    store.close();
  }
  return { page: page.address, webhook: webhook.address, stop };
}
