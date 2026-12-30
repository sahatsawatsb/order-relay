import { join } from "node:path";
import express, { type Express, type Router } from "express";
import type { Store } from "./store.ts";

/** The page that shows the latest orders and where each one has got to. The demo can add its own parts in front. */
export function createPage(store: Store, demo?: Router): Express {
  const app = express();
  app.disable("x-powered-by");

  // Other computers cannot reach this server, but other websites in the same browser can try, and the
  // browser does not let them fake these two headers. Checking Host stops a website that points its own
  // name at this computer to read the orders. Checking Origin stops one that presses Try again from outside.
  // A missing Origin is fine: a browser leaves it out when it opens this page, but never when it sends a POST.
  app.use((request, response, next) => {
    // Stops a website that hides this page in a frame and gets someone to click Try again without knowing it.
    response.set("Content-Security-Policy", "frame-ancestors 'none'");
    const host = request.get("Host") ?? "";
    const origin = request.get("Origin") ?? `http://${host}`;
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && origin === `http://${host}`) next();
    else response.sendStatus(403);
  });

  app.get("/api/orders", (_request, response) => {
    response.json(store.list());
  });

  app.post("/api/deliveries/:id/retry", (request, response) => {
    response.json({ queued: store.tryAgain(Number(request.params.id)) });
  });

  // The files come last, because looking for one takes a moment. If the program stopped in that moment,
  // a request for the orders would find the database closed.
  if (demo) app.use(demo);
  app.use(express.static(join(import.meta.dirname, "../web")));
  return app;
}
