import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from './db.js';
import { createAdminRouter } from './routes/admin.js';
import { createClientRouter } from './routes/client.js';
import { createInvitesRouter } from './routes/invites.js';
import { createTvLoginPageRouter } from './routes/tvLoginPage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);
const IS_PROD = process.env.NODE_ENV === 'production';

const adminPassword = process.env.ADMIN_PASSWORD || '';
if (adminPassword.length < 10) {
  console.error('Falta ADMIN_PASSWORD (mínimo 10 caracteres). Configurala como variable de entorno.');
  process.exit(1);
}
if (IS_PROD && !process.env.SESSION_SECRET) {
  console.warn('[aviso] Sin SESSION_SECRET: tu sesión del panel se cerrará en cada reinicio del servidor.');
}

export async function buildApp() {
  await initDb();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render está detrás de un proxy: req.ip / req.protocol correctos
  app.use(express.json({ limit: '256kb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.use('/api/client', createClientRouter());
  app.use(createTvLoginPageRouter());
  app.use(createInvitesRouter());
  app.use('/admin/api', createAdminRouter({ adminPassword, secureCookies: IS_PROD }));

  // Panel (HTML/JS estático) con cabeceras estrictas.
  app.use(
    '/admin',
    (_req, res, next) => {
      res.set({
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
      });
      next();
    },
    express.static(path.join(__dirname, '..', 'public', 'admin'), { index: 'index.html' })
  );
  app.get('/', (_req, res) => {
    if (process.env.HIDE_ROOT_REDIRECT === '1') return res.status(404).type('text/plain').send('Not Found');
    return res.redirect('/admin/');
  });
  app.get('/robots.txt', (_req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

  app.use((err, _req, res, _next) => {
    console.error('[server]', err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
  const app = await buildApp();
  app.listen(PORT, () => console.log(`Servidor de licencias CineCast en http://localhost:${PORT}/admin/`));
}
