-- The public demo deploy checks that boticaya_catalog_reader_dev is read-only on the catalog
-- tables and answers 503 otherwise. 007 gave that role INSERT/DELETE on product_images, which
-- broke the published catalog. This removes the write access; image upload needs its own role
-- before it is used again. Run with the maintenance role. Applied to dev Supabase on 2026-12-07.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP POLICY IF EXISTS catalog_service_image_insert ON public.product_images;
DROP POLICY IF EXISTS catalog_service_image_delete ON public.product_images;
REVOKE INSERT, DELETE ON public.product_images FROM boticaya_catalog_reader_dev;
COMMIT;
