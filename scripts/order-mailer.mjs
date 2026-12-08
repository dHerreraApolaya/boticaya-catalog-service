// Local process that emails the order confirmation. It only makes outbound connections
// (Supabase and the SMTP server), so nothing on this machine is exposed to the internet.
// Run: pnpm mailer            (reads .env.mailer)
//      pnpm mailer -- --once  (one pass, then exit)
import nodemailer from 'nodemailer';
import { readConfig } from '../dist/config.js';
import { createPool } from '../dist/database/pool.js';
import { sendPendingConfirmations } from '../dist/modules/notifications/orderConfirmationEmail.js';

const env = process.env;
const once = process.argv.includes('--once');
const pollSeconds = Math.max(10, Number(env.MAILER_POLL_SECONDS ?? 30));

async function createTransport() {
  if (env.MAILER_SMTP_USER && env.MAILER_SMTP_PASSWORD) {
    return {
      transport: nodemailer.createTransport({
        host: env.MAILER_SMTP_HOST ?? 'smtp.gmail.com',
        port: Number(env.MAILER_SMTP_PORT ?? 465),
        secure: true,
        auth: { user: env.MAILER_SMTP_USER, pass: env.MAILER_SMTP_PASSWORD },
      }),
      from: `"Botica Ya" <${env.MAILER_FROM ?? env.MAILER_SMTP_USER}>`,
      preview: false,
    };
  }
  // No SMTP credentials: use an Ethereal test inbox. Nothing is delivered; a preview URL is printed.
  const account = await nodemailer.createTestAccount();
  return {
    transport: nodemailer.createTransport({
      host: account.smtp.host,
      port: account.smtp.port,
      secure: account.smtp.secure,
      auth: { user: account.user, pass: account.pass },
    }),
    from: '"Botica Ya (prueba)" <no-reply@example.test>',
    preview: true,
  };
}

let pool;
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

try {
  pool = createPool(readConfig(env));
  const { transport, from, preview } = await createTransport();
  await transport.verify();
  process.stdout.write(preview
    ? 'Modo prueba (Ethereal): los correos no se entregan; se muestra un enlace de vista previa.\n'
    : 'Servidor SMTP verificado.\n');

  const send = async (message) => {
    const info = await transport.sendMail({ from, ...message });
    if (preview) process.stdout.write(`Vista previa: ${nodemailer.getTestMessageUrl(info)}\n`);
  };

  do {
    try {
      const result = await sendPendingConfirmations(pool, send);
      if (result.sent || result.failed) {
        process.stdout.write(`Enviados: ${result.sent}, fallidos: ${result.failed}\n`);
      }
    } catch {
      process.stderr.write('No se pudo consultar la base de datos; se reintenta en el próximo ciclo.\n');
    }
    if (once || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, pollSeconds * 1000));
  } while (!stopping);
} catch (error) {
  process.stderr.write(`No se pudo iniciar el envío de correos (${error?.code ?? error?.name ?? 'error'}). Revisa .env.mailer; no se muestran credenciales.\n`);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
