import { STATUS_CODES } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { Delivery, Store } from "./store.ts";

export interface Destination {
  name: string;
  url: string;
}

export interface Retry {
  firstWait: number; // milliseconds, doubled after each failed attempt
  longestWait: number;
  attempts: number;
}

/** Gives a destination that is down about six hours to come back. */
export const RETRY: Retry = { firstWait: 10_000, longestWait: 3_600_000, attempts: 15 };

const ANSWER_LIMIT = 5000;
const LOOK_AGAIN_AFTER = 100;
const PAUSE_AFTER_PROBLEM = 1000;

export function waitAfter(failedAttempts: number, { firstWait, longestWait }: Retry): number {
  return Math.min(firstWait * 2 ** (failedAttempts - 1), longestWait);
}

/**
 * Passes saved orders on. Each destination has its own loop, so one that is down never slows another.
 * The loops keep no list of their own. They ask the database what is due, so a restart changes nothing.
 * Returns a function that stops the loops once the orders being sent right now are finished.
 */
export function startForwarder(store: Store, destinations: Destination[], retry: Retry): () => Promise<void> {
  let stopping = false;

  /** Sends the next order that is due. Returns false if there is none. */
  async function sendNext({ name, url }: Destination): Promise<boolean> {
    const delivery = store.nextDue(name);
    if (!delivery) return false;
    const attempt = delivery.attempts + 1;
    if (attempt > retry.attempts) {
      // Every attempt was made, but the last result could not be saved, perhaps because the disk is
      // nearly full. Without this limit, the same order would go out again and again.
      store.giveUp(delivery.id, "it may have arrived, but the result could not be saved");
      return true;
    }
    // Counted before sending. If the database cannot be written at all, this throws and nothing goes out.
    store.countAttempt(delivery.id);
    const error = await post(url, delivery);
    // If the program dies on this line, the order goes out again after a restart.
    if (error === null) store.markSent(delivery.id);
    else if (attempt < retry.attempts) store.postpone(delivery.id, error, Date.now() + waitAfter(attempt, retry));
    else store.giveUp(delivery.id, error);
    return true;
  }

  async function run(destination: Destination): Promise<void> {
    while (!stopping) {
      try {
        if (!(await sendNext(destination))) await sleep(LOOK_AGAIN_AFTER);
      } catch (error) {
        // The file is locked or the disk is full. The orders are still in it, so wait and carry on.
        console.error(`Cannot send to ${destination.name} right now: ${(error as Error).message}`);
        await sleep(PAUSE_AFTER_PROBLEM);
      }
    }
  }

  const loops = destinations.map(run);
  return async () => {
    stopping = true;
    await Promise.all(loops);
  };
}

/** Sends one order. Returns null if the destination took it, or the reason it did not. */
async function post(url: string, { orderId, body }: Delivery): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": orderId },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_LIMIT),
    });
    // Only the status matters. Dropping the rest frees the connection, and must not undo a success.
    response.body?.cancel().catch(() => {});
    return response.ok ? null : `answered ${response.status} ${STATUS_CODES[response.status] ?? ""}`.trim();
  } catch (error) {
    // This reason is shown on the page, so it never holds the address. Many webhook addresses are secret.
    const { name, cause } = error as Error & { cause?: { code?: string } };
    if (name === "TimeoutError") return `no answer within ${ANSWER_LIMIT / 1000} seconds`;
    return `connection failed (${cause?.code ?? name})`;
  }
}
