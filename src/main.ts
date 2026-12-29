import { existsSync } from "node:fs";
import { type Destination, RETRY } from "./forwarder.ts";
import { type Ports, type Relay, type Settings, startRelay } from "./relay.ts";

const { WEBHOOK_SECRET, DESTINATIONS, DATABASE, PAGE_PORT, WEBHOOK_PORT, WEBHOOK_HOST } = process.env;

// With || and not ??, so that a setting left blank in a file, such as "PAGE_PORT=", gets its default.
const ports: Ports = {
  pagePort: Number(PAGE_PORT || 3000),
  webhookPort: Number(WEBHOOK_PORT || 3001),
  webhookHost: WEBHOOK_HOST || "127.0.0.1",
};

/** Refuses an address that is not http(s), or that has a user name or password in it, because fetch does too. */
function isWebAddress(text: string): boolean {
  const url = URL.parse(text);
  return url !== null && ["http:", "https:"].includes(url.protocol) && url.username + url.password === "";
}

function readDestinations(text = ""): Destination[] {
  const destinations = text.split(",").map((part) => {
    const [name = "", ...address] = part.split("=");
    return { name: name.trim(), url: address.join("=").trim() };
  });
  const names = new Set(destinations.map(({ name }) => name));
  const valid = destinations.every(({ name, url }) => name && isWebAddress(url));
  // The text is not repeated in the message, because webhook addresses are often secret.
  if (!valid || names.size < destinations.length) {
    throw new Error("Set DESTINATIONS to where orders should go, for example: sheet=https://example.com/a,chat=https://example.com/b");
  }
  return destinations;
}

function readSettings(): Settings {
  if (!WEBHOOK_SECRET?.trim()) {
    throw new Error("Set WEBHOOK_SECRET to the secret your shop signs with. Without it, anyone could send orders.");
  }
  return {
    ...ports,
    secret: WEBHOOK_SECRET,
    destinations: readDestinations(DESTINATIONS),
    // SQLite takes a blank name for a temporary database, which is gone when the program stops.
    database: DATABASE || "orders.db",
    retry: RETRY,
  };
}

async function start(): Promise<void> {
  // With nothing set, this is a demo with a made-up shop. If demo/ is deleted, the rest still works.
  const demo = new URL("../demo/demo.ts", import.meta.url);
  // A blank setting counts as set here. Somebody forgot to fill it in, and a demo would hide that.
  const isDemo = existsSync(demo) && [WEBHOOK_SECRET, DESTINATIONS, DATABASE].every((setting) => setting === undefined);
  const relay: Relay = isDemo ? await (await import(demo.href)).startDemo(ports) : await startRelay(readSettings());

  console.log(`${isDemo ? "Demo" : "Page"}: ${relay.page}`);
  console.log(`Webhook: ${relay.webhook}/webhooks/orders`);

  // One Ctrl+C under "npm start" arrives twice. The second must not cut off an order being sent.
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (!stopping) relay.stop();
      stopping = true;
    });
  }
}

start().catch((error) => {
  // Another port comes second in the advice, because two copies of the program can send the same order twice.
  const portTaken = `Port ${error.port} is in use. If this program is already running, stop it first. If not, set PAGE_PORT or WEBHOOK_PORT to another number.`;
  console.error(error.code === "EADDRINUSE" ? portTaken : error.message);
  process.exit(1);
});
