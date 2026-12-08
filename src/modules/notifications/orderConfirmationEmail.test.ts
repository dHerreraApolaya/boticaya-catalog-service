import { describe, expect, it, vi } from "vitest";
import { renderOrderConfirmation, sendPendingConfirmations, type OrderEmailData } from "./orderConfirmationEmail.js";

const order: OrderEmailData = {
  id: "0d7a1c55-3b2e-4f61-9a8c-5e4d3c2b1a00",
  status: "pending_confirmation",
  contactName: "Ana <script>",
  contactEmail: "ana@example.test",
  subtotalCents: 2500,
  deliveryFeeCents: 500,
  totalCents: 3000,
  createdAt: new Date("2026-12-07T20:00:00Z"),
  items: [{ name: "Paracetamol 500 mg", quantity: 2, unitPriceCents: 1250 }],
  fulfillment: { method: "delivery", district: "Chorrillos", address: "Av. Siempre Viva 123" },
  pickupPoint: null,
  paymentMethod: "cash",
};

describe("order confirmation email", () => {
  it("shows the order number, lines, totals, delivery and payment, escaping customer text", () => {
    const email = renderOrderConfirmation(order);
    expect(email.to).toBe("ana@example.test");
    expect(email.subject).toBe("Botica Ya – Pedido N.° 0D7A1C55 recibido");
    expect(email.text).toContain("2 × Paracetamol 500 mg: S/ 25.00");
    expect(email.text).toContain("Envío: S/ 5.00");
    expect(email.text).toContain("Total: S/ 30.00");
    expect(email.text).toContain("Delivery a Av. Siempre Viva 123, Chorrillos");
    expect(email.text).toContain("Efectivo al recibir el pedido");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("Ana &#60;script&#62;");
  });

  it("describes pickup and a pending prescription without any prescription content", () => {
    const email = renderOrderConfirmation({
      ...order,
      status: "pending_prescription",
      deliveryFeeCents: 0,
      fulfillment: { method: "pickup", district: null, address: null },
      pickupPoint: { name: "Local principal", address: "Cuadra 3 de Av. Matellini", district: "Chorrillos", schedule: "9 a 20" },
    });
    expect(email.text).toContain("Recojo en Local principal: Cuadra 3 de Av. Matellini, Chorrillos (9 a 20)");
    expect(email.text).toContain("Recibimos tu receta");
    expect(email.text).not.toContain("Envío");
    expect(email.text).toContain("Efectivo al recoger el pedido");
    expect(email.html).not.toMatch(/prescriptions\/|\.webp/);
  });
});

const fakeDb = (pendingIds: string[]) => {
  const updates: { sql: string; params: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("confirmation_email_attempts < $1")) return { rows: pendingIds.map((id) => ({ id })) };
    if (sql.startsWith("UPDATE")) { updates.push({ sql, params }); return { rows: [] }; }
    if (sql.includes("FROM orders.orders WHERE id")) {
      return { rows: [{ id: params[0], status: "pending_confirmation", contact_name: "Ana", contact_email: "ana@example.test",
        subtotal_cents: "2500", delivery_fee_cents: "0", total_cents: "2500", created_at: new Date() }] };
    }
    if (sql.includes("order_items")) return { rows: [{ product_name: "Paracetamol", quantity: 1, unit_price_cents: "2500" }] };
    if (sql.includes("fulfillments")) return { rows: [{ method: "pickup", name: "Local", pickup_address: "Matellini", pickup_district: "Chorrillos", schedule: "9 a 20" }] };
    if (sql.includes("payments")) return { rows: [{ method: "cash" }] };
    return { rows: [] };
  });
  return { db: { query } as never, updates };
};

describe("sending pending confirmations", () => {
  it("marks an order as sent only after the email is accepted, and logs no address", async () => {
    const { db, updates } = fakeDb(["0d7a1c55-3b2e-4f61-9a8c-5e4d3c2b1a00"]);
    const send = vi.fn(async () => undefined);
    const log = vi.fn();
    expect(await sendPendingConfirmations(db, send, log)).toEqual({ sent: 1, failed: 0 });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "ana@example.test" }));
    expect(updates[0]!.sql).toContain("confirmation_email_sent_at = now()");
    expect(JSON.stringify(log.mock.calls)).not.toContain("ana@example.test");
  });

  it("counts a failed attempt and leaves the order pending", async () => {
    const { db, updates } = fakeDb(["0d7a1c55-3b2e-4f61-9a8c-5e4d3c2b1a00"]);
    const send = vi.fn(async () => { throw new Error("smtp down"); });
    const log = vi.fn();
    expect(await sendPendingConfirmations(db, send, log)).toEqual({ sent: 0, failed: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.sql).toContain("confirmation_email_attempts + 1");
    expect(log.mock.calls[0]![0]).toContain("email_failed");
  });
});
