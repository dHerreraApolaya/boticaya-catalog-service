import { createApp } from './app.js';
import { readConfig } from './config.js';
import { createPool } from './database/pool.js';
import { createProductImagesService } from './modules/productImages/productImages.service.js';
import { createSupabaseImageStorage } from './modules/productImages/storage.js';

const config = readConfig(process.env);
const pool = createPool(config);
pool.on('error', () => console.error('Idle database connection failed'));
await pool.query('SELECT 1');
const server = createApp(pool, {
  ordersEnabled: config.BOTICAYA_ORDERS_ENABLED,
  accessTokenSecret: config.BOTICAYA_ACCESS_TOKEN_SECRET,
  imagesBaseUrl: config.SUPABASE_URL,
  imageAdmin: config.BOTICAYA_IMAGE_ADMIN_ENABLED
    ? createProductImagesService({
        pool,
        supabaseUrl: config.SUPABASE_URL!,
        storage: createSupabaseImageStorage({ url: config.SUPABASE_URL!, serviceKey: config.SUPABASE_SERVICE_ROLE_KEY! }),
      })
    : undefined,
  prescriptionStorage:
    config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY
      ? createSupabaseImageStorage({
          url: config.SUPABASE_URL,
          serviceKey: config.SUPABASE_SERVICE_ROLE_KEY,
          bucket: 'prescriptions',
        })
      : undefined,
}).listen(
  config.PORT,
  config.BOTICAYA_HOST,
  () => process.stdout.write(`Express listening on port ${config.PORT}\n`)
);
server.requestTimeout = 15000;
server.headersTimeout = 10000;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    const timeout = setTimeout(() => process.exit(1), 10000).unref();
    server.close(() => {
      void pool.end().then(() => {
        clearTimeout(timeout);
        process.exit(0);
      });
    });
    server.closeIdleConnections();
  });
}
