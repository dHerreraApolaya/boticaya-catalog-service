-- Prescription products can be ordered with an uploaded prescription (BK-27, partial).
-- Images go to a PRIVATE bucket through catalog-service only (service key, re-encoded to
-- WebP without metadata). Orders that carry one wait as pending_prescription until a
-- pharmacist reviews them (review screen not built yet, BK-28).
-- Run with the maintenance role (postgres on Supabase). Applied to dev Supabase on 2026-12-07.
BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('prescriptions', 'prescriptions', false, 5242880, ARRAY['image/webp'])
ON CONFLICT (id) DO UPDATE
SET public = false, file_size_limit = 5242880, allowed_mime_types = ARRAY['image/webp'];

CREATE TABLE orders.prescriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    storage_path TEXT NOT NULL UNIQUE CHECK (storage_path ~ '^[0-9]{4}-[0-9]{2}/[0-9a-f-]{36}\.webp$'),
    claim_hash TEXT NOT NULL CHECK (claim_hash ~ '^[0-9a-f]{64}$'),
    customer_id UUID,
    order_id UUID UNIQUE REFERENCES orders.orders(id),
    status TEXT NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'approved', 'rejected')),
    consent_version TEXT NOT NULL CHECK (length(consent_version) BETWEEN 1 AND 40),
    consented_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders.prescriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY backend_access ON orders.prescriptions TO boticaya_orders_backend USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON orders.prescriptions TO boticaya_orders_backend;
CREATE POLICY catalog_service_access ON orders.prescriptions TO boticaya_catalog_reader_dev
    USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON orders.prescriptions TO boticaya_catalog_reader_dev;
GRANT UPDATE (order_id) ON orders.prescriptions TO boticaya_catalog_reader_dev;

ALTER TABLE orders.orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders.orders ADD CONSTRAINT orders_status_check CHECK (status IN (
    'pending_prescription', 'pending_confirmation', 'preparing', 'ready', 'in_transit',
    'completed', 'expired_without_pickup', 'cancelled'));

-- Same reservation as before, but a prescription product passes when the order carries a
-- prescription. The two-argument version keeps rejecting them.
SET LOCAL ROLE boticaya_inventory_owner;
CREATE FUNCTION inventory.reserve_catalog_stock(
    product_ids TEXT[], quantities INTEGER[], prescription_attached BOOLEAN)
RETURNS TABLE (id TEXT, sku TEXT, name TEXT, price_in_cents INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
    product RECORD;
    wanted INTEGER;
BEGIN
    IF product_ids IS NULL OR quantities IS NULL OR prescription_attached IS NULL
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
        ELSIF product.requires_prescription AND NOT prescription_attached THEN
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
REVOKE ALL ON FUNCTION inventory.reserve_catalog_stock(TEXT[], INTEGER[], BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION inventory.reserve_catalog_stock(TEXT[], INTEGER[], BOOLEAN)
    TO boticaya_orders_backend, boticaya_catalog_reader_dev;
RESET ROLE;

COMMIT;
