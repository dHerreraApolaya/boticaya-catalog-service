-- Home delivery with cash on delivery (BK-21). Districts, fees and the minimum order
-- (S/ 5 by default, subtotal before the fee) live in the database. Applied to dev Supabase on 2026-12-07.
BEGIN;

CREATE TABLE orders.delivery_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    district TEXT NOT NULL UNIQUE CHECK (length(trim(district)) BETWEEN 1 AND 100),
    fee_cents INTEGER NOT NULL CHECK (fee_cents BETWEEN 0 AND 100000),
    min_order_cents INTEGER NOT NULL DEFAULT 500 CHECK (min_order_cents BETWEEN 0 AND 10000000),
    dispatch_point_id UUID NOT NULL REFERENCES orders.pickup_points(id),
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders.delivery_zones ENABLE ROW LEVEL SECURITY;
CREATE POLICY delivery_zones_read ON orders.delivery_zones FOR SELECT TO boticaya_orders_backend USING (true);
GRANT SELECT ON orders.delivery_zones TO boticaya_orders_backend;
CREATE POLICY catalog_service_read ON orders.delivery_zones FOR SELECT TO boticaya_catalog_reader_dev USING (active);
GRANT SELECT ON orders.delivery_zones TO boticaya_catalog_reader_dev;

INSERT INTO orders.delivery_zones (district, fee_cents, dispatch_point_id)
SELECT zone.district, zone.fee_cents, pp.id
FROM (VALUES ('Chorrillos', 500), ('Barranco', 700), ('Santiago de Surco', 800)) AS zone(district, fee_cents)
CROSS JOIN orders.pickup_points pp
WHERE pp.code = 'local-principal';

ALTER TABLE orders.payments DROP CONSTRAINT payments_check;
ALTER TABLE orders.payments
    ADD CONSTRAINT payments_cash_fulfillment_check
    CHECK (method <> 'cash' OR fulfillment_method IN ('pickup', 'delivery'));

COMMIT;
