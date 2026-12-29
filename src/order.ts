/** The few fields that are saved and passed on. Nothing else the shop sends is kept. */
export interface Order {
  id: string;
  name: string;
  customer: string;
  total: string;
  currency: string;
  orderedAt: string;
}

/** Reads a Shopify order, or returns null if it lacks something we need. */
export function readOrder(body: Buffer): Order | null {
  let data;
  try {
    // Order IDs can have more digits than a JavaScript number can hold, and rounding would make two
    // orders look like one. So every number stays as the text that arrived. This also fits Shopify's
    // API version 2027-04, where IDs become strings and should not be expected to hold only digits.
    data = JSON.parse(body.toString(), (_key, value, { source }) =>
      typeof value === "number" ? source : value,
    );
  } catch {
    return null;
  }

  const customer = [data?.customer?.first_name, data?.customer?.last_name].filter(Boolean).join(" ");
  const order: Order = {
    id: data?.id,
    name: data?.name,
    customer: customer.trim() || "Guest",
    total: data?.total_price,
    currency: data?.currency,
    orderedAt: data?.created_at,
  };
  const complete = Object.values(order).every((value) => typeof value === "string" && value.trim() !== "");
  // The order ID is also sent in a header, and those hold only plain visible characters.
  return complete && /^[!-~]+$/.test(order.id) ? order : null;
}
