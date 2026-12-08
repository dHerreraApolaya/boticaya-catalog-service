import type { Pool } from "pg";

export interface OrderEmailData {
  id: string;
  status: string;
  contactName: string;
  contactEmail: string;
  subtotalCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  createdAt: Date;
  items: { name: string; quantity: number; unitPriceCents: number }[];
  fulfillment: { method: string; district: string | null; address: string | null } | null;
  pickupPoint: { name: string; address: string; district: string; schedule: string } | null;
  paymentMethod: string | null;
}

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export type SendEmail = (message: EmailMessage) => Promise<void>;

const MAX_ATTEMPTS = 5;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const money = (cents: number) => `S/ ${(cents / 100).toFixed(2)}`;

export const orderNumber = (id: string) => id.slice(0, 8).toUpperCase();

const paymentLabel = (method: string | null, fulfillment: string | undefined) =>
  method === "cash"
    ? fulfillment === "delivery" ? "Efectivo al recibir el pedido" : "Efectivo al recoger el pedido"
    : "Por confirmar";

/** Never includes the prescription photo or any link to it: health data stays out of email. */
export function renderOrderConfirmation(order: OrderEmailData): EmailMessage {
  const number = orderNumber(order.id);
  const delivery = order.fulfillment?.method === "delivery";
  const where = delivery
    ? `Delivery a ${order.fulfillment?.address ?? ""}, ${order.fulfillment?.district ?? ""}`
    : order.pickupPoint
      ? `Recojo en ${order.pickupPoint.name}: ${order.pickupPoint.address}, ${order.pickupPoint.district} (${order.pickupPoint.schedule})`
      : "Recojo en la botica";
  const prescription = order.status === "pending_prescription"
    ? "Recibimos tu receta. Un químico farmacéutico la revisará antes de preparar el pedido."
    : null;
  const lines = order.items.map((item) => ({
    label: `${item.quantity} × ${item.name}`,
    amount: money(item.quantity * item.unitPriceCents),
  }));
  const totals = [
    { label: "Subtotal", amount: money(order.subtotalCents) },
    ...(delivery ? [{ label: "Envío", amount: money(order.deliveryFeeCents) }] : []),
    { label: "Total", amount: money(order.totalCents) },
  ];
  const payment = paymentLabel(order.paymentMethod, order.fulfillment?.method);

  const text = [
    `Hola ${order.contactName},`,
    "",
    `Recibimos tu pedido N.° ${number}.`,
    ...(prescription ? ["", prescription] : []),
    "",
    ...lines.map((line) => `${line.label}: ${line.amount}`),
    ...totals.map((line) => `${line.label}: ${line.amount}`),
    "",
    `Entrega: ${where}`,
    `Pago: ${payment}`,
    "",
    "Gracias por comprar en Botica Ya.",
  ].join("\n");

  const row = (label: string, amount: string, bold = false) =>
    `<tr><td style="padding:4px 0">${bold ? "<b>" : ""}${escapeHtml(label)}${bold ? "</b>" : ""}</td>` +
    `<td style="padding:4px 0;text-align:right">${bold ? "<b>" : ""}${escapeHtml(amount)}${bold ? "</b>" : ""}</td></tr>`;
  const html = `<!doctype html><html lang="es"><body style="font-family:Arial,sans-serif;color:#1f2937;max-width:560px;margin:auto">
<h2 style="color:#047857">Botica Ya</h2>
<p>Hola ${escapeHtml(order.contactName)},</p>
<p>Recibimos tu pedido <b>N.° ${escapeHtml(number)}</b>.</p>
${prescription ? `<p style="background:#fef3c7;padding:8px;border-radius:6px">${escapeHtml(prescription)}</p>` : ""}
<table style="width:100%;border-collapse:collapse">
${lines.map((line) => row(line.label, line.amount)).join("\n")}
<tr><td colspan="2"><hr style="border:none;border-top:1px solid #e5e7eb"></td></tr>
${totals.map((line) => row(line.label, line.amount, line.label === "Total")).join("\n")}
</table>
<p><b>Entrega:</b> ${escapeHtml(where)}<br><b>Pago:</b> ${escapeHtml(payment)}</p>
<p>Gracias por comprar en Botica Ya.</p>
</body></html>`;

  return { to: order.contactEmail, subject: `Botica Ya – Pedido N.° ${number} recibido`, html, text };
}

type Queryable = Pick<Pool, "query">;

async function loadOrder(db: Queryable, id: string): Promise<OrderEmailData | null> {
  const { rows } = await db.query(
    `SELECT id, status, contact_name, contact_email, subtotal_cents, delivery_fee_cents, total_cents, created_at
     FROM orders.orders WHERE id = $1`,
    [id],
  );
  const order = rows[0];
  if (!order) return null;
  const items = await db.query(
    `SELECT product_name, quantity, unit_price_cents FROM orders.order_items WHERE order_id = $1 ORDER BY product_name`,
    [id],
  );
  const fulfillment = await db.query(
    `SELECT f.method, f.district, f.address, p.name, p.address AS pickup_address, p.district AS pickup_district, p.schedule
     FROM orders.fulfillments f LEFT JOIN orders.pickup_points p ON p.id = f.warehouse_id
     WHERE f.order_id = $1 LIMIT 1`,
    [id],
  );
  const payment = await db.query(`SELECT method FROM orders.payments WHERE order_id = $1 LIMIT 1`, [id]);
  const f = fulfillment.rows[0];
  return {
    id: order.id,
    status: order.status,
    contactName: order.contact_name,
    contactEmail: order.contact_email,
    subtotalCents: Number(order.subtotal_cents),
    deliveryFeeCents: Number(order.delivery_fee_cents ?? 0),
    totalCents: Number(order.total_cents),
    createdAt: order.created_at,
    items: items.rows.map((item) => ({
      name: item.product_name,
      quantity: Number(item.quantity),
      unitPriceCents: Number(item.unit_price_cents),
    })),
    fulfillment: f ? { method: f.method, district: f.district, address: f.address } : null,
    pickupPoint: f?.name
      ? { name: f.name, address: f.pickup_address, district: f.pickup_district, schedule: f.schedule }
      : null,
    paymentMethod: payment.rows[0]?.method ?? null,
  };
}

export interface MailerRunResult {
  sent: number;
  failed: number;
}

/**
 * Sends the confirmation for orders that do not have one yet. An order is marked as sent only after
 * the provider accepts the email; failures count attempts and stop after MAX_ATTEMPTS.
 * Logs never contain the recipient address.
 */
export async function sendPendingConfirmations(
  db: Queryable,
  send: SendEmail,
  log: (line: string) => void = console.log,
  batchSize = 10,
): Promise<MailerRunResult> {
  const pending = await db.query(
    `SELECT id FROM orders.orders
     WHERE confirmation_email_sent_at IS NULL AND confirmation_email_attempts < $1
     ORDER BY created_at LIMIT $2`,
    [MAX_ATTEMPTS, batchSize],
  );
  const result: MailerRunResult = { sent: 0, failed: 0 };
  for (const { id } of pending.rows as { id: string }[]) {
    try {
      const order = await loadOrder(db, id);
      if (!order) continue;
      await send(renderOrderConfirmation(order));
      await db.query(
        `UPDATE orders.orders SET confirmation_email_sent_at = now()
         WHERE id = $1 AND confirmation_email_sent_at IS NULL`,
        [id],
      );
      result.sent += 1;
      log(JSON.stringify({ event: "email_sent", template: "order_confirmation", order: orderNumber(id) }));
    } catch (error) {
      await db.query(
        `UPDATE orders.orders SET confirmation_email_attempts = confirmation_email_attempts + 1 WHERE id = $1`,
        [id],
      );
      result.failed += 1;
      const reason = error instanceof Error ? error.name : "unknown";
      log(JSON.stringify({ event: "email_failed", template: "order_confirmation", order: orderNumber(id), reason }));
    }
  }
  return result;
}
