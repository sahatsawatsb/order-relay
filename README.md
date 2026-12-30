# Order relay

Takes new orders from an online shop and passes them on to a team's spreadsheet and chat, without losing any while one of those is down.

![The sheet goes offline while three orders come in. The chat gets them at once, and the sheet's copies wait. When the sheet is back, all three reach it](docs/demo.gif)

## What it does

- Saves every order first, then confirms it to the shop and passes it on
- Keeps one copy when the shop sends an order again. A test sends 30 copies at once and checks that exactly one is saved
- Refuses fake orders. Every real one carries the shop's signature
- Gives each destination, such as the sheet or the chat, its own queue, so one that is down does not slow the others
- Tries again by itself, and leaves a Try again button when it has given up

## Run it

You need Node.js 24 or later.

```sh
npm install
npm start
```

Then open http://localhost:3000. Without any settings this is a demo. The shop, the sheet and the chat are made up, and everything is gone when you stop it.

`npm test` runs the tests, and `npm run check` checks the types.

## How orders are kept safe

1. **Saved first.** An order is saved together with the list of places it has to go to, and only then does the shop get its answer ([webhook.ts](src/webhook.ts)). Shopify waits [5 seconds](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries) at most, so passing the order on comes later.
2. **Repeats stop at the database.** The order's ID is the primary key, and one insert decides whether an order is new ([store.ts](src/store.ts)). Shopify suggests checking its [webhook ID](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries#ignoring-duplicates), but the signature does not cover that ID. Someone with an old message could change the webhook ID and send the order again.
3. **One queue for each destination.** A loop for each destination asks the database what is due ([forwarder.ts](src/forwarder.ts)), so a restart carries on where it stopped.

Orders are sent at least once, so the same order can reach a destination more than once. This happens when the program stops after sending an order and before saving the result, or when it cannot save the result. It also happens when a destination takes the order but answers with an error, or not within 5 seconds. Then the order goes out again on every try, up to 15 times.

Every copy has the order's ID in its `Idempotency-Key` header, so the destination can drop repeats. The demo's sheet writes over the same row, while a chat would show the message again.

## Use it with a real shop

In Shopify, create a webhook for the event "Order creation" in JSON format. Its URL is your own `https://` address followed by `/webhooks/orders`. Then start the program with these settings. To keep them in a file, use `node --env-file=.env src/main.ts`.

| Setting | What it is |
|---|---|
| `WEBHOOK_SECRET` | The secret that the shop signs its webhooks with |
| `DESTINATIONS` | Names and addresses, such as `sheet=https://example.com/a,chat=https://example.com/b` |
| `DATABASE` | The database file, or `orders.db` if not set |
| `PAGE_PORT`, `WEBHOOK_PORT` | 3000 and 3001 if not set |
| `WEBHOOK_HOST` | `127.0.0.1` if not set. Use `0.0.0.0` if other computers have to reach the webhook |

Only the webhook port may be opened to the internet. Shopify sends to `https://` addresses only, so put a proxy or a tunnel with HTTPS in front of it. The page shows customers and has no login, so it answers only the computer it runs on.

Each destination gets a `POST` like this, and has to answer with a 2xx status within 5 seconds:

```json
{"id":"5600000001001","name":"#1001","customer":"Maya Lindqvist","total":"48.00","currency":"USD","orderedAt":"2026-03-14T10:00:00+07:00"}
```

If it does not, the order is sent again after 10 seconds, then 20, and so on up to an hour apart. After 15 tries, which take about six hours, it waits for someone to press Try again.

Do not rename or remove a destination while orders wait for it. They stay under the old name and are never sent.

## Limits

This is a sample. The shop, the sheet and the chat are made up, and it has not been tested with a real Shopify shop. Google Sheets and Slack do not take this JSON as it is, so each would need a small adapter.

Only new orders are passed on, not later changes or cancellations. If this program itself is off, Shopify tries again for [4 hours](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries#retries-and-failures), and an order that it cannot deliver by then never gets here. When deliveries keep failing, Shopify also [deletes the webhook](https://help.shopify.com/en/manual/fulfillment/setup/notifications/webhooks). Then nothing gets here until you create it again.

An order can reach a destination more than once, as described above, and one that had to wait can get there after newer ones. Run only one copy of the program at a time, because two can send the same order. There is no login, and nobody gets a message when the program gives up on an order. Orders stay in the database file, with the customers' names, until you delete them.

Node's SQLite module is still a [release candidate](https://nodejs.org/api/sqlite.html), so a bigger job should move to PostgreSQL.

Built with Node.js, TypeScript, Express and SQLite. The page is plain HTML, CSS and JavaScript.
