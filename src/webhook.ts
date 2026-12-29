import express, { type ErrorRequestHandler, type Express } from "express";
import { readOrder } from "./order.ts";
import { isSigned } from "./signature.ts";
import type { Store } from "./store.ts";

/**
 * The only part that may face the internet. It saves an order and answers at once. Passing it on comes
 * later, because Shopify waits 5 seconds at most, and a destination that is down could use up all of them.
 */
export function createWebhook(store: Store, secret: string, destinations: string[]): Express {
  const app = express();
  app.disable("x-powered-by");

  // The signature covers the exact bytes that were sent, so nothing may parse or unpack them first.
  const rawBody = express.raw({ type: () => true, limit: "2mb", inflate: false });

  app.post("/webhooks/orders", rawBody, (request, response) => {
    response.type("text");
    const body: Buffer = request.body ?? Buffer.alloc(0);
    if (!isSigned(body, request.get("X-Shopify-Hmac-Sha256") ?? "", secret)) {
      response.status(401).send("wrong signature");
      return;
    }
    if (request.get("X-Shopify-Topic") !== "orders/create") {
      response.send("ignored");
      return;
    }
    const order = readOrder(body);
    if (!order) {
      // The shop did send this, so someone should know that it was not saved.
      console.error("Webhook: refused an order that is not complete");
      response.status(422).send("not a complete order");
      return;
    }
    response.send(store.add(order, destinations) ? "accepted" : "duplicate");
  });

  const onError: ErrorRequestHandler = (error, _request, response, _next) => {
    // Express sets "expose" when the sender made the mistake, such as a body that is too big.
    // Of our own errors only the message is logged, because the request holds a customer's order.
    if (!error.expose) console.error(`Webhook: ${error.message}`);
    response.status(error.status ?? 500).type("text").send(error.expose ? error.message : "not saved, please send it again");
  };
  app.use(onError);
  return app;
}
