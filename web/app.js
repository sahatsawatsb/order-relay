export const byId = (id) => document.getElementById(id);

/** Makes an element. Text goes in as textContent, never as HTML, because customers choose their own names. */
export function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export const say = (text) => (byId("result").textContent = text);

let latestPress = 0;

/** Does what a button is for, then says how it went, unless another button was pressed in the meantime. */
export async function press(action) {
  const thisPress = ++latestPress;
  const sentence = await action();
  if (thisPress === latestPress) say(sentence);
}

/** True once at least one try has finished. */
export const hasResult = ({ status, lastError }) => status !== "waiting" || lastError !== null;

const STATUS = { waiting: "Waiting", sent: "Sent", failed: "Gave up" };
const shown = new Map(); // order ID -> what the page shows for it, and the data it was made from

function deliveryPart(order, delivery) {
  const { destination, status, attempts, lastError } = delivery;
  const part = element("div", `delivery ${status}`);
  part.append(element("span", "destination", destination), element("span", "status", STATUS[status]));
  if (lastError) part.append(element("span", "reason", `${attempts === 1 ? "1 try" : `${attempts} tries`}: ${lastError}`));
  else if (attempts > 1) part.append(element("span", "reason", `on try ${attempts}`));
  if (status === "failed") {
    const button = element("button", "", "Try again");
    button.setAttribute("aria-label", `Try again: ${order.name} to ${destination}`);
    button.addEventListener("click", () => press(() => tryAgain(order, delivery)));
    part.append(button);
  }
  return part;
}

function orderPart(order) {
  const item = element("li", "order");
  item.tabIndex = -1;
  const about = element("div", "about");
  about.append(element("strong", "", order.name), element("span", "", order.customer), element("span", "total", `${order.total} ${order.currency}`));
  const deliveries = element("div", "deliveries");
  deliveries.append(...order.deliveries.map((delivery) => deliveryPart(order, delivery)));
  item.append(about, deliveries);
  return item;
}

/** Changes only what is new, so that the keyboard focus and the scroll position stay where they are. */
function showOrders(orders) {
  byId("no-orders").hidden = orders.length > 0;
  const current = new Set(orders.map(({ id }) => id));
  for (const [id, { item }] of shown) {
    if (current.has(id)) continue;
    item.remove();
    shown.delete(id);
  }
  let below = null; // the next older order, which is already in its place
  for (const order of orders.toReversed()) {
    const data = JSON.stringify(order);
    const old = shown.get(order.id);
    if (old?.data !== data) {
      const item = orderPart(order);
      const hadFocus = old?.item.contains(document.activeElement);
      if (old) old.item.replaceWith(item);
      else byId("orders").insertBefore(item, below);
      if (hadFocus) item.focus({ preventScroll: true });
      shown.set(order.id, { item, data });
    }
    below = shown.get(order.id).item;
  }
}

export async function refreshOrders() {
  const orders = await (await fetch("/api/orders")).json();
  showOrders(orders);
  return orders;
}

/** Refreshes until the check passes or time runs out, and returns the latest orders either way. */
export async function refreshUntil(check, seconds = 6) {
  const end = Date.now() + seconds * 1000;
  let orders = await refreshOrders();
  while (!check(orders) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    orders = await refreshOrders();
  }
  return orders;
}

async function tryAgain({ name }, { id, destination }) {
  const { ok } = await fetch(`/api/deliveries/${id}/retry`, { method: "POST" });
  if (!ok) return `The relay could not put order ${name} back in line, so press Try again once more.`;
  // An old order leaves the list as soon as it has arrived everywhere. Newer orders can also push out one that
  // still waits, but only when 100 older deliveries have not arrived, because the list always has the oldest 100.
  const find = (orders) => {
    const all = orders.flatMap(({ deliveries }) => deliveries);
    const older = all.filter((one) => one.id < id && one.status !== "sent").length;
    return all.find((one) => one.id === id) ?? { status: older < 100 ? "sent" : "waiting", lastError: null };
  };
  const { status, lastError } = find(await refreshUntil((orders) => hasResult(find(orders))));
  if (status === "sent") return `Order ${name} was sent to the ${destination}.`;
  if (lastError) return `The ${destination} did not confirm order ${name} this time: ${lastError}.`;
  return `Order ${name} was put back in line for the ${destination}.`;
}

async function keepFresh() {
  try {
    await refreshOrders();
    byId("problem").textContent = "";
  } catch {
    say(""); // what it says may no longer be true when the relay is back
    // Written only once, because a screen reader reads it aloud again each time it is written.
    byId("problem").textContent ||= "The relay is not running. This page carries on when it is back.";
  }
  setTimeout(keepFresh, 500);
}

keepFresh();
