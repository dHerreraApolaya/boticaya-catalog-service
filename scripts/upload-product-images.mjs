// Bulk upload of product photos from a folder. Each file is named after the product SKU
// (or product id), e.g. PAR-500-VIT.jpg. Every file goes through the same server-side
// processing as the admin endpoint (format check, metadata removal, WebP re-encode).
// Dry run by default; pass --apply to upload.
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from '../dist/config.js';
import { createPool } from '../dist/database/pool.js';
import { createProductImagesService } from '../dist/modules/productImages/productImages.service.js';
import { createSupabaseImageStorage } from '../dist/modules/productImages/storage.js';
import { MAX_UPLOAD_BYTES } from '../dist/modules/productImages/imageProcessor.js';

const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
let pool;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { apply: { type: 'boolean', default: false }, 'skip-existing': { type: 'boolean', default: true } },
  });
  const folder = positionals[0];
  if (!folder) throw new Error('Uso: pnpm images:upload <carpeta> [--apply]');
  const config = readConfig(process.env);
  if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY');
  pool = createPool(config);
  const service = createProductImagesService({
    pool,
    supabaseUrl: config.SUPABASE_URL,
    storage: createSupabaseImageStorage({ url: config.SUPABASE_URL, serviceKey: config.SUPABASE_SERVICE_ROLE_KEY }),
  });
  const files = (await readdir(folder)).filter((name) => EXTENSIONS.has(extname(name).toLowerCase())).sort();
  const summary = { files: files.length, uploaded: 0, skipped: 0, unknown: [], failed: [] };
  for (const name of files) {
    const key = basename(name, extname(name));
    const product = await pool.query(
      'SELECT id, name FROM public.products WHERE id = $1 OR sku_key = catalog_internal.normalize($1) LIMIT 1',
      [key],
    );
    const row = product.rows[0];
    if (!row) { summary.unknown.push(name); continue; }
    if (values['skip-existing'] && (await service.list(row.id)).length) { summary.skipped += 1; continue; }
    const path = join(folder, name);
    if ((await stat(path)).size > MAX_UPLOAD_BYTES) { summary.failed.push(`${name}: supera 5 MB`); continue; }
    if (!values.apply) { summary.uploaded += 1; continue; }
    try {
      await service.upload(row.id, await readFile(path), row.name);
      summary.uploaded += 1;
      process.stdout.write(`✓ ${name} → ${row.id}\n`);
    } catch (error) {
      summary.failed.push(`${name}: ${error?.reason ?? 'error al subir'}`);
    }
  }
  process.stdout.write(JSON.stringify({ mode: values.apply ? 'applied' : 'dry-run', ...summary }, null, 2) + '\n');
  if (summary.failed.length) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`Carga de imágenes cancelada: ${error instanceof Error && error.message.startsWith('Uso') || error?.message?.startsWith('Faltan') ? error.message : 'revisa la carpeta, la configuración y los permisos.'}\n`);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
