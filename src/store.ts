import { DatabaseSync } from "node:sqlite";
import type { Order } from "./order.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id          TEXT PRIMARY KEY,
  body        TEXT NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS deliveries (
  id          INTEGER PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders (id),
  destination TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'sent', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  due_at      INTEGER NOT NULL,
  last_error  TEXT,
  UNIQUE (order_id, destination)
) STRICT;
CREATE INDEX IF NOT EXISTS deliveries_by_status ON deliveries (status, destination, due_at);`;

/** One order on its way to one destination. */
export interface Delivery {
  id: number;
  orderId: string;
  body: string;
  attempts: number; // made so far
}

/** An order as the page shows it. */
export interface SavedOrder extends Order {
  deliveries: {
    id: number;
    destination: string;
    status: "waiting" | "sent" | "failed";
    attempts: number;
    lastError: string | null;
  }[];
}

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    // The timeout waits for a short lock, such as someone looking at the file with another tool.
    this.#db = new DatabaseSync(path, { timeout: 500 });
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  /**
   * Saves an order together with one delivery per destination. Returns false if it is already here.
   * There is no "look first, then save": the insert itself decides, so copies cannot slip in between.
   * It goes by the order's ID and not by the X-Shopify-Webhook-Id header, because the signature covers
   * only the body. Someone with an old message could change that header and send the order again.
   */
  add(order: Order, destinations: string[]): boolean {
    const now = Date.now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const { changes } = this.#db
        .prepare("INSERT INTO orders (id, body, received_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING")
        .run(order.id, JSON.stringify(order), now);
      const isNew = changes === 1;
      if (isNew) {
        const insert = this.#db.prepare("INSERT INTO deliveries (order_id, destination, due_at) VALUES (?, ?, ?)");
        for (const destination of destinations) insert.run(order.id, destination, now);
      }
      this.#db.exec("COMMIT");
      return isNew;
    } catch (error) {
      // When the disk is full, SQLite has already undone it, and a second ROLLBACK would hide the real error.
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * The delivery that has waited longest past its time, or undefined if nothing is due yet.
   * This only looks. A second copy of the program would find the same one and send it too, so several
   * machines would need one shared database and a query that also reserves what it finds.
   */
  nextDue(destination: string): Delivery | undefined {
    return this.#db
      .prepare(
        `SELECT deliveries.id, order_id AS orderId, body, attempts
         FROM deliveries JOIN orders ON orders.id = order_id
         WHERE destination = ? AND status = 'waiting' AND due_at <= ?
         ORDER BY due_at, deliveries.id LIMIT 1`,
      )
      .get(destination, Date.now()) as Delivery | undefined;
  }

  /** Counts an attempt that is about to be made. Throws if that cannot be saved. */
  countAttempt(id: number): void {
    this.#db.prepare("UPDATE deliveries SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  markSent(id: number): void {
    this.#db.prepare("UPDATE deliveries SET status = 'sent', last_error = NULL WHERE id = ?").run(id);
  }

  postpone(id: number, error: string, dueAt: number): void {
    this.#db.prepare("UPDATE deliveries SET last_error = ?, due_at = ? WHERE id = ?").run(error, dueAt, id);
  }

  /** Stops trying, but keeps the delivery and the reason so that a person can send it again. */
  giveUp(id: number, error: string): void {
    this.#db.prepare("UPDATE deliveries SET status = 'failed', last_error = ? WHERE id = ?").run(error, id);
  }

  /** Puts a failed delivery back in its queue and counts from zero. Returns false if it had not failed. */
  tryAgain(id: number): boolean {
    const { changes } = this.#db
      .prepare(
        `UPDATE deliveries SET status = 'waiting', attempts = 0, last_error = NULL, due_at = ?
         WHERE id = ? AND status = 'failed'`,
      )
      .run(Date.now(), id);
    return changes === 1;
  }

  /**
   * The newest 100 orders, and the orders of the 100 oldest deliveries that have not arrived. Newest first.
   * SQLite's own rowid goes up with every order that is saved, so it tells which ones are new.
   */
  list(): SavedOrder[] {
    const rows = this.#db
      .prepare(
        `SELECT body, json_group_array(json_object(
           'id', deliveries.id, 'destination', destination, 'status', status,
           'attempts', attempts, 'lastError', last_error
         ) ORDER BY deliveries.id) AS deliveries
         FROM orders JOIN deliveries ON order_id = orders.id
         WHERE orders.rowid IN (SELECT rowid FROM orders ORDER BY rowid DESC LIMIT 100)
           OR orders.id IN (SELECT order_id FROM deliveries WHERE status IN ('waiting', 'failed') ORDER BY id LIMIT 100)
         GROUP BY orders.rowid ORDER BY orders.rowid DESC`,
      )
      .all() as { body: string; deliveries: string }[];
    return rows.map(({ body, deliveries }) => ({ ...JSON.parse(body), deliveries: JSON.parse(deliveries) }));
  }
}
