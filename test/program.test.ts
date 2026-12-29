import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { orderJson, PATIENT, query, run, SECRET, send, startDestination, temporaryDatabase } from "./helpers.ts";

async function webhookOf(t: TestContext, started: { output: string }): Promise<string> {
  await t.waitFor(() => assert.match(started.output, /Webhook: \S+/), PATIENT);
  return started.output.match(/Webhook: (http:\/\/[^/]+)/)![1]!;
}

test("sends what was left in the database after a crash", async (t) => {
  const sheet = await startDestination(t);
  sheet.answer = () => {}; // takes the order but never says so
  // A blank DATABASE counts as not set, so the orders must be in orders.db and not in memory.
  const settings = { WEBHOOK_SECRET: SECRET, DESTINATIONS: `sheet=${sheet.url}/?key=a=b==`, DATABASE: "" };

  const first = run(t, settings);
  const address = await webhookOf(t, first);
  for (const id of [1, 2, 3]) assert.equal(await (await send(address, orderJson({ id }))).text(), "accepted");
  await t.waitFor(() => assert.equal(sheet.attempts.length, 1), PATIENT);
  first.program.kill("SIGKILL");
  await first.stopped;

  sheet.answer = (response) => void response.sendStatus(200);
  run(t, settings);
  await t.waitFor(() => assert.deepEqual(sheet.received.map(({ key }) => key), ["1", "2", "3"]), PATIENT);
  // Order 1 went out twice, both times with the same key: at least once, not exactly once.
  assert.equal(sheet.attempts.length, 4);
  assert.equal(sheet.received[0]?.address, "/?key=a=b==", "the whole address must be used");
});

test("finishes the order being sent before it stops, even when Ctrl+C arrives twice", async (t) => {
  const sheet = await startDestination(t);
  let answerNow = () => {};
  sheet.answer = (response) => (answerNow = () => void response.sendStatus(200));
  const DATABASE = temporaryDatabase();
  const started = run(t, { WEBHOOK_SECRET: SECRET, DESTINATIONS: `sheet=${sheet.url}/?secret-path`, DATABASE });
  const address = await webhookOf(t, started);
  await send(address, orderJson());
  await t.waitFor(() => assert.equal(sheet.attempts.length, 1), PATIENT);
  for (const signal of ["SIGINT", "SIGINT", "SIGTERM"] as const) {
    started.program.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const late = await send(address, orderJson({ id: 1002 }));
  assert.equal(await late.text(), "accepted", "the port must stay taken, or a new copy could send the first order again");

  answerNow();
  const [code] = await started.stopped;
  assert.equal(code, 0);
  assert.deepEqual(query(DATABASE, "SELECT status FROM deliveries"), [{ status: "sent" }, { status: "waiting" }]);
  assert.doesNotMatch(started.output, /Person|test-secret|secret-path/, "no customer, secret or address may be printed");
});

test("a second copy on the same port stops before it sends anything, and says why", async (t) => {
  const sheet = await startDestination(t);
  sheet.answer = () => {}; // so the order stays due
  const settings = { WEBHOOK_SECRET: SECRET, DESTINATIONS: `sheet=${sheet.url}`, DATABASE: temporaryDatabase() };
  const address = await webhookOf(t, run(t, settings));
  await send(address, orderJson());
  await t.waitFor(() => assert.equal(sheet.attempts.length, 1), PATIENT);

  const second = run(t, { ...settings, WEBHOOK_PORT: new URL(address).port });
  const [code] = await second.stopped;
  assert.equal(code, 1);
  assert.match(second.output, /^Port \d+ is in use\. If this program is already running, stop it first\./m);
  assert.deepEqual(query(settings.DATABASE, "SELECT attempts FROM deliveries"), [{ attempts: 1 }]);
});

test("does not start with a blank secret or without destinations, and says how to fix it", async (t) => {
  const DATABASE = temporaryDatabase();
  const cases: [Record<string, string>, RegExp][] = [
    [{ WEBHOOK_SECRET: "", DESTINATIONS: "", DATABASE: "" }, /Set WEBHOOK_SECRET/],
    [{ WEBHOOK_SECRET: "  ", DESTINATIONS: "sheet=https://example.com" }, /Set WEBHOOK_SECRET/],
    [{ DESTINATIONS: "sheet=https://example.com" }, /Set WEBHOOK_SECRET/],
    [{ WEBHOOK_SECRET: SECRET }, /Set DESTINATIONS/],
    [{ WEBHOOK_SECRET: SECRET, DESTINATIONS: "https://example.com/secret-path" }, /Set DESTINATIONS/],
    [{ WEBHOOK_SECRET: SECRET, DESTINATIONS: "sheet=ftp://example.com/secret-path" }, /Set DESTINATIONS/],
    [{ WEBHOOK_SECRET: SECRET, DESTINATIONS: "sheet=https://secret-path@example.com" }, /Set DESTINATIONS/],
    [{ WEBHOOK_SECRET: SECRET, DESTINATIONS: "sheet=https://:secret-path@example.com" }, /Set DESTINATIONS/],
    [{ WEBHOOK_SECRET: SECRET, DESTINATIONS: "sheet=https://example.com/secret-path,sheet=https://example.com" }, /Set DESTINATIONS/],
  ];
  await Promise.all(
    cases.map(async ([settings, advice]) => {
      const started = run(t, { DATABASE, ...settings });
      const [code] = await started.stopped;
      assert.equal(code, 1);
      assert.match(started.output, advice);
      assert.doesNotMatch(started.output, /Webhook:|secret-path|test-secret/);
    }),
  );
});
