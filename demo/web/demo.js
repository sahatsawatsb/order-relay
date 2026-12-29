// app.js is in web/. The page server offers both folders at the same address.
import { byId, element, hasResult, press, refreshOrders, refreshUntil, say } from "./app.js";

const ROWS_IN_VIEW = 6;
let sheetIsOnline = true;

const post = async (path) => (await fetch(path, { method: "POST" })).json();
const count = (number, word) => `${number} ${word}${number === 1 ? "" : "s"}`;
const clock = (time) => new Date(time).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function sheetRow(cells) {
  const row = element("tr");
  row.append(element("th"), ...cells.map((text) => element("td", "", text)));
  return row;
}

const orderCells = ({ name, customer, total, currency, orderedAt }) => [name, customer, total, currency, clock(orderedAt)];

function chatMessage({ name, customer, total, currency, orderedAt }) {
  const message = element("li");
  message.append(element("span", "from", "Order relay"), element("time", "", clock(orderedAt)));
  message.append(element("p", "", `New order ${name} from ${customer}, ${total} ${currency}`));
  return message;
}

/** Adds what is new at the end and scrolls to it. Starts over if the demo was restarted. */
function addNew(list, items, make, scroller) {
  if (items.length < list.childElementCount) list.replaceChildren();
  const added = items.slice(list.childElementCount).map(make);
  list.append(...added);
  if (added.length > 0) scroller?.scrollTo({ top: scroller.scrollHeight });
}

async function refreshDemo() {
  const state = await (await fetch("/demo/state")).json();
  sheetIsOnline = state.sheetIsOnline;
  byId("power").textContent = sheetIsOnline ? "Take the sheet offline" : "Bring the sheet back";
  byId("sheet-state").textContent = sheetIsOnline ? "Online" : "Offline";
  byId("sheet").classList.toggle("offline", !sheetIsOnline);
  const blankRows = Math.max(0, ROWS_IN_VIEW - state.rows.length);
  byId("blank-rows").replaceChildren(...Array.from({ length: blankRows }, () => sheetRow(["", "", "", "", ""])));
  // The sheet scrolls only when it is full. Until then, scrolling would hide its first row where scroll bars take up room.
  addNew(byId("rows"), state.rows, (order) => sheetRow(orderCells(order)), blankRows === 0 ? byId("grid") : null);
  addNew(byId("messages"), state.messages, chatMessage, byId("messages"));
  return state;
}

/** Waits until every destination has had one chance, and returns the order as the relay now has it. */
async function afterFirstTries(id) {
  const find = (orders) => orders.find((order) => order.id === id);
  return find(await refreshUntil((orders) => find(orders)?.deliveries.every(hasResult) ?? true));
}

const places = (order, wanted) =>
  order.deliveries.filter(({ status }) => status === wanted).map(({ destination }) => `the ${destination}`).join(" and ");

// Each button returns one sentence, made from what the relay, the sheet and the chat really answered.
const buttons = {
  async once() {
    const { id, name, replies } = await post("/demo/orders/once");
    const order = await afterFirstTries(id);
    if (!order) return `The relay answered ${replies[0].status} ${replies[0].answer} to order ${name}.`;
    const [sent, waiting] = [places(order, "sent"), places(order, "waiting")];
    // In the past tense, because the order moves on while this sentence is still on the page.
    return `Order ${name} was ${replies[0].answer}${sent && ` and reached ${sent}`}${waiting && `, while its copy for ${waiting} had to wait`}.`;
  },

  async twice() {
    const { id, name, replies } = await post("/demo/orders/twice");
    await afterFirstTries(id);
    const { rows, messages } = await refreshDemo();
    const answered = (text) => replies.filter(({ answer }) => answer === text).length;
    const [inSheet, inChat] = [rows, messages].map((list) => list.filter((order) => order.id === id).length);
    const answers = `${answered("accepted")} was accepted, ${answered("duplicate")} was dropped as a duplicate`;
    const arrived = `${inSheet ? count(inSheet, "row") : "no row yet"} in the sheet and ${count(inChat, "message")} in the chat`;
    return `The shop sent ${name} twice at once: ${answers}, and it has ${arrived}.`;
  },

  async fake() {
    const { id, name, replies } = await post("/demo/orders/fake");
    const saved = await afterFirstTries(id);
    return `The relay answered ${replies[0].status} ${replies[0].answer} to the fake order ${name}, and ${saved ? "it was saved" : "nothing was saved"}.`;
  },

  power: () => (sheetIsOnline ? takeOffline() : bringBack()),
};

async function takeOffline() {
  const { answer } = await post("/demo/sheet/offline");
  return `The sheet now answers ${answer}, so place an order and watch it wait.`;
}

async function bringBack() {
  const orders = await refreshOrders(); // looks first, because the relay starts sending as soon as the sheet is back
  const { answer } = await post("/demo/sheet/online");
  const started = Date.now();
  const forSheet = (orders, wanted) =>
    orders
      .filter(({ deliveries }) => deliveries.some(({ destination, status }) => destination === "sheet" && status === wanted))
      .map(({ id }) => id);

  const waited = forSheet(orders, "waiting");
  const gaveUp = forSheet(orders, "failed").length;
  const back = `The sheet answers ${answer} again`;
  const rest = gaveUp ? `, but the relay had given up on ${count(gaveUp, "order")}, so press Try again` : "";
  if (waited.length === 0) return `${back}${rest || ", and no order was waiting for it"}.`;

  say(`${back}, and ${count(waited.length, "order")} will reach it on the next try.`);
  const stillWaits = (orders) => forSheet(orders, "waiting").some((id) => waited.includes(id));
  const sent = forSheet(await refreshUntil((orders) => !stillWaits(orders), 10), "sent");
  const arrived = waited.filter((id) => sent.includes(id)).length;
  const seconds = Math.ceil((Date.now() - started) / 1000);
  return `${back}, and ${arrived} of ${count(waited.length, "waiting order")} reached it within ${count(seconds, "second")}${rest}.`;
}

for (const [id, action] of Object.entries(buttons)) {
  byId(id).addEventListener("click", async ({ detail }) => {
    if (id === "power" && detail > 1) return; // the second half of a double click would undo the first
    await press(action);
    await refreshDemo();
  });
}

async function keepFresh() {
  await refreshDemo().catch(() => {}); // app.js already says when the relay is not running
  setTimeout(keepFresh, 500);
}

keepFresh();
