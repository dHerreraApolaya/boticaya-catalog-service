-- Orders module inside catalog-service (separable later into its own service).
-- Reuses the existing orders.* schema, aligns product ids with the TEXT catalog ids,
-- adds request idempotency, pickup points and an atomic stock reservation function.
-- Run with a maintenance role that owns the orders schema (postgres on Supabase).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM orders.carts) OR EXISTS (SELECT 1 FROM orders.cart_items)
       OR EXISTS (SELECT 1 FROM orders.orders) OR EXISTS (SELECT 1 FROM orders.order_items) THEN
        RAISE EXCEPTION 'orders.* must be empty before changing product_id to TEXT';
    END IF;
END
$guard$;

-- 1. Product ids are TEXT in the catalog.
ALTER TABLE orders.cart_items
    ALTER COLUMN product_id TYPE TEXT USING product_id::text,
    ADD CONSTRAINT cart_items_product_fk FOREIGN KEY (product_id) REFERENCES public.products(id);
ALTER TABLE orders.order_items
    ALTER COLUMN product_id TYPE TEXT USING product_id::text,
    ADD CONSTRAINT order_items_product_fk FOREIGN KEY (product_id) REFERENCES public.products(id);

-- 2. Idempotent order creation (one key per customer).
ALTER TABLE orders.orders
    ADD COLUMN idempotency_key UUID,
    ADD COLUMN request_hash TEXT CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT orders_idempotency_complete CHECK ((idempotency_key IS NULL) = (request_hash IS NULL));
CREATE UNIQUE INDEX orders_customer_idempotency_key
    ON orders.orders (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 3. Pickup points (no stores table existed). fulfillments.warehouse_id points here.
CREATE TABLE orders.pickup_points (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
    address TEXT NOT NULL CHECK (length(trim(address)) BETWEEN 1 AND 250),
    district TEXT NOT NULL CHECK (length(trim(district)) BETWEEN 1 AND 100),
    schedule TEXT NOT NULL CHECK (length(trim(schedule)) BETWEEN 1 AND 200),
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders.pickup_points ENABLE ROW LEVEL SECURITY;
CREATE POLICY pickup_points_read ON orders.pickup_points FOR SELECT TO boticaya_orders_backend USING (true);
GRANT SELECT ON orders.pickup_points TO boticaya_orders_backend;
ALTER TABLE orders.fulfillments
    ADD CONSTRAINT fulfillments_pickup_point_fk FOREIGN KEY (warehouse_id) REFERENCES orders.pickup_points(id);

INSERT INTO orders.pickup_points (code, name, address, district, schedule)
VALUES ('local-principal', 'Botica Ya – Local principal', 'Dirección por confirmar', 'Lima',
        'Lunes a sábado, 9:00 a. m. a 8:00 p. m.');

-- 4. Atomic stock reservation. Only Inventory may change available_quantity
--    (catalog_internal.protect_inventory_projection), so the function lives in the
--    inventory schema and runs as its owner. Orders only gets EXECUTE.
GRANT SELECT, UPDATE (available_quantity) ON public.products TO boticaya_inventory_owner;
GRANT SELECT ON public.categories, public.brands TO boticaya_inventory_owner;
CREATE POLICY inventory_stock_read ON public.products FOR SELECT TO boticaya_inventory_owner USING (true);
CREATE POLICY inventory_stock_write ON public.products FOR UPDATE TO boticaya_inventory_owner
    USING (true) WITH CHECK (true);
CREATE POLICY inventory_stock_category_read ON public.categories FOR SELECT TO boticaya_inventory_owner USING (true);
CREATE POLICY inventory_stock_brand_read ON public.brands FOR SELECT TO boticaya_inventory_owner USING (true);
GRANT USAGE ON SCHEMA catalog_internal, extensions TO boticaya_inventory_owner;
GRANT EXECUTE ON FUNCTION catalog_internal.normalize(TEXT) TO boticaya_inventory_owner;

SET LOCAL ROLE boticaya_inventory_owner;
CREATE FUNCTION inventory.reserve_catalog_stock(product_ids TEXT[], quantities INTEGER[])
RETURNS TABLE (id TEXT, sku TEXT, name TEXT, price_in_cents INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
    product RECORD;
    wanted INTEGER;
BEGIN
    IF product_ids IS NULL OR quantities IS NULL
       OR cardinality(product_ids) = 0 OR cardinality(product_ids) > 100
       OR cardinality(product_ids) <> cardinality(quantities)
       OR (SELECT count(DISTINCT x) FROM unnest(product_ids) x) <> cardinality(product_ids)
       OR EXISTS (SELECT 1 FROM unnest(quantities) q WHERE q IS NULL OR q < 1 OR q > 1000) THEN
        RAISE EXCEPTION 'invalid_items' USING ERRCODE = 'P0001';
    END IF;
    FOR product IN
        SELECT p.id, p.status, p.requires_prescription, p.available_quantity
        FROM public.products p WHERE p.id = ANY (product_ids) ORDER BY p.id FOR UPDATE
    LOOP
        wanted := quantities[array_position(product_ids, product.id)];
        IF product.status <> 'published' THEN
            RAISE EXCEPTION 'unknown_product' USING ERRCODE = 'P0001', DETAIL = product.id;
        ELSIF product.requires_prescription THEN
            RAISE EXCEPTION 'prescription_required' USING ERRCODE = 'P0001', DETAIL = product.id;
        ELSIF product.available_quantity < wanted THEN
            RAISE EXCEPTION 'insufficient_stock' USING ERRCODE = 'P0001', DETAIL = product.id;
        END IF;
    END LOOP;
    IF (SELECT count(*) FROM public.products p WHERE p.id = ANY (product_ids)) <> cardinality(product_ids) THEN
        RAISE EXCEPTION 'unknown_product' USING ERRCODE = 'P0001';
    END IF;
    RETURN QUERY
    UPDATE public.products p
    SET available_quantity = p.available_quantity - r.quantity
    FROM unnest(product_ids, quantities) AS r(product_id, quantity)
    WHERE p.id = r.product_id
    RETURNING p.id, p.sku, p.name, p.price_in_cents;
END
$$;
REVOKE ALL ON FUNCTION inventory.reserve_catalog_stock(TEXT[], INTEGER[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA inventory TO boticaya_orders_backend;
GRANT EXECUTE ON FUNCTION inventory.reserve_catalog_stock(TEXT[], INTEGER[]) TO boticaya_orders_backend;
RESET ROLE;

-- 5. Least-privilege access for the catalog-service login role (it already reads the catalog).
--    Authorization per customer is enforced in the service; RLS limits the role to these tables.
GRANT USAGE ON SCHEMA orders TO boticaya_catalog_reader_dev;
GRANT SELECT, INSERT, UPDATE ON orders.carts TO boticaya_catalog_reader_dev;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders.cart_items TO boticaya_catalog_reader_dev;
GRANT SELECT, INSERT ON orders.orders, orders.order_items, orders.fulfillments, orders.payments
    TO boticaya_catalog_reader_dev;
GRANT SELECT ON orders.pickup_points TO boticaya_catalog_reader_dev;
CREATE POLICY catalog_service_access ON orders.carts TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_access ON orders.cart_items TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_access ON orders.orders TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_access ON orders.order_items TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_access ON orders.fulfillments TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_access ON orders.payments TO boticaya_catalog_reader_dev USING (true) WITH CHECK (true);
CREATE POLICY catalog_service_read ON orders.pickup_points FOR SELECT TO boticaya_catalog_reader_dev USING (active);
SET LOCAL ROLE boticaya_inventory_owner;
GRANT USAGE ON SCHEMA inventory TO boticaya_catalog_reader_dev;
GRANT EXECUTE ON FUNCTION inventory.reserve_catalog_stock(TEXT[], INTEGER[]) TO boticaya_catalog_reader_dev;
RESET ROLE;

COMMIT;
