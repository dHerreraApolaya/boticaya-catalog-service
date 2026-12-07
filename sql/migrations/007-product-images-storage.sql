-- Product image storage. Public read-only bucket served by Supabase Storage; uploads go
-- only through catalog-service (administrator token + server-side re-encoding to WebP)
-- using the service role key, never from browsers.
-- Run with the maintenance role (postgres on Supabase).
BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('product-images', 'product-images', true, 5242880, ARRAY['image/webp'])
ON CONFLICT (id) DO UPDATE
SET public = true, file_size_limit = 5242880, allowed_mime_types = ARRAY['image/webp'];

-- catalog-service login role: add and remove published image rows (it already reads them
-- through boticaya_catalog_app). Pending rows are never written by this flow.
GRANT INSERT, DELETE ON public.product_images TO boticaya_catalog_reader_dev;
CREATE POLICY catalog_service_image_insert ON public.product_images FOR INSERT TO boticaya_catalog_reader_dev
    WITH CHECK (bucket = 'product-images' AND status = 'published');
CREATE POLICY catalog_service_image_delete ON public.product_images FOR DELETE TO boticaya_catalog_reader_dev
    USING (bucket = 'product-images');

COMMIT;
