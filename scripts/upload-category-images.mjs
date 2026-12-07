// Uploads one reference photo per category (file named after the category slug, e.g.
// medicamentos.jpg). Products without their own photo show it labeled "Imagen referencial".
// Files are re-encoded server-side like product photos. Dry run unless --apply.
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from '../dist/config.js';
import { createPool } from '../dist/database/pool.js';
import { processProductImage } from '../dist/modules/productImages/imageProcessor.js';
import { categoryImagePath, createSupabaseImageStorage } from '../dist/modules/productImages/storage.js';

const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
let pool;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { apply: { type: 'boolean', default: false } } });
  const folder = positionals[0];
  if (!folder) throw new Error('Uso: pnpm images:categories <carpeta> [--apply]');
  const config = readConfig(process.env);
  if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY');
  pool = createPool(config);
  const slugs = new Set((await pool.query('SELECT slug FROM public.categories WHERE is_active')).rows.map((row) => row.slug));
  const storage = createSupabaseImageStorage({ url: config.SUPABASE_URL, serviceKey: config.SUPABASE_SERVICE_ROLE_KEY });
  const summary = { uploaded: [], unknown: [], missing: [], failed: [] };
  for (const name of (await readdir(folder)).filter((file) => EXTENSIONS.has(extname(file).toLowerCase())).sort()) {
    const slug = basename(name, extname(name)).toLowerCase();
    if (!slugs.has(slug)) { summary.unknown.push(name); continue; }
    try {
      const image = await processProductImage(await readFile(join(folder, name)));
      if (values.apply) await storage.upload(categoryImagePath(slug), image.data, image.mimeType, { replace: true, cacheSeconds: 3600 });
      summary.uploaded.push(`${slug} (${image.width}x${image.height})`);
      slugs.delete(slug);
    } catch (error) {
      summary.failed.push(`${name}: ${error?.reason ?? 'error al subir'}`);
    }
  }
  summary.missing = [...slugs];
  process.stdout.write(JSON.stringify({ mode: values.apply ? 'applied' : 'dry-run', ...summary }, null, 2) + '\n');
  if (summary.failed.length) process.exitCode = 1;
} catch (error) {
  const known = error instanceof Error && /^(Uso|Faltan)/.test(error.message);
  process.stderr.write(`Carga cancelada: ${known ? error.message : 'revisa la carpeta, la configuración y los permisos.'}\n`);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
