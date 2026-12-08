-- Order confirmation email sent by a local mailer process (scripts/order-mailer.mjs).
-- The mailer logs in as boticaya_order_mailer: it can read what the email shows and mark the
-- email as sent, nothing else. Its password is set outside this file (ALTER ROLE ... PASSWORD).
-- Orders that already exist are marked as handled so test orders never get an email.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE orders.orders
    ADD COLUMN confirmation_email_sent_at TIMESTAMPTZ,
    ADD COLUMN confirmation_email_attempts SMALLINT NOT NULL DEFAULT 0
        CHECK (confirmation_email_attempts BETWEEN 0 AND 10);
UPDATE orders.orders SET confirmation_email_sent_at = created_at;
CREATE INDEX orders_confirmation_email_pending
    ON orders.orders (created_at) WHERE confirmation_email_sent_at IS NULL;

DO $role$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'boticaya_order_mailer') THEN
        CREATE ROLE boticaya_order_mailer LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 3;
    END IF;
END
$role$;

GRANT USAGE ON SCHEMA orders TO boticaya_order_mailer;
GRANT SELECT (id, status, contact_name, contact_email, subtotal_cents, delivery_fee_cents, total_cents,
              created_at, confirmation_email_sent_at, confirmation_email_attempts)
    ON orders.orders TO boticaya_order_mailer;
GRANT UPDATE (confirmation_email_sent_at, confirmation_email_attempts) ON orders.orders TO boticaya_order_mailer;
GRANT SELECT (order_id, product_name, quantity, unit_price_cents) ON orders.order_items TO boticaya_order_mailer;
GRANT SELECT (order_id, warehouse_id, method, district, address) ON orders.fulfillments TO boticaya_order_mailer;
GRANT SELECT (order_id, method) ON orders.payments TO boticaya_order_mailer;
GRANT SELECT (id, name, address, district, schedule) ON orders.pickup_points TO boticaya_order_mailer;

CREATE POLICY order_mailer_read ON orders.orders FOR SELECT TO boticaya_order_mailer USING (true);
CREATE POLICY order_mailer_mark ON orders.orders FOR UPDATE TO boticaya_order_mailer USING (true) WITH CHECK (true);
CREATE POLICY order_mailer_read ON orders.order_items FOR SELECT TO boticaya_order_mailer USING (true);
CREATE POLICY order_mailer_read ON orders.fulfillments FOR SELECT TO boticaya_order_mailer USING (true);
CREATE POLICY order_mailer_read ON orders.payments FOR SELECT TO boticaya_order_mailer USING (true);
CREATE POLICY order_mailer_read ON orders.pickup_points FOR SELECT TO boticaya_order_mailer USING (true);

COMMIT;
