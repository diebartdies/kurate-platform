const express = require('express');
const dotenv = require('dotenv');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const config = require('./config/appConfig');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const connectDB = require('./config/database');
const User = require('./models/User');
const { calculateMonthlyInvoiceAmount } = require('./utils/categoryBilling');
const ActivityLog = require('./models/ActivityLog');
const AccessLog = require('./models/AccessLog');
const { getClientIp } = require('./utils/clientIp');
const { isKnownAdminIp, resolveAdminIpLabel } = require('./utils/adminKnownIps');
const sendEmail = require('./sendEmail');
const { resolveWhatsappNumber } = require('./utils/contactNumber');
const smsNotifications = require('./services/smsNotifications');
const appLogger = require('./utils/appLogger');
const adminLogsController = require('./controllers/adminLogsController');
const billingConfig = require('./utils/billingConfig');
const billingConfigController = require('./controllers/billingConfigController');
const { buildSocialCopy } = require('./utils/socialCopy');

// Connect to database
connectDB();

const { refreshLocationRegistry } = require('./utils/seoLocations');

function scheduleSeoLocationRefresh() {
  const run = () => {
    refreshLocationRegistry()
      .then((registry) => {
        console.log(`[SEO] Location registry refreshed: ${registry.totalPages} pages`);
      })
      .catch((error) => {
        console.error('[SEO] Location registry refresh failed:', error.message);
      });
  };

  setTimeout(run, 10 * 1000);
  setInterval(run, 24 * 60 * 60 * 1000);
}

scheduleSeoLocationRefresh();

const app = express();

// Trust proxy for Nginx
app.set('trust proxy', 1);

// Body parser
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// Cookie parser
app.use(cookieParser());

// Set security headers
app.use(helmet({
  // Disable CSP for the prototype so external Unsplash images 
  // and inline frontend scripts/styles are allowed to load
  contentSecurityPolicy: false,
  // Avoid console noise on HTTP / non-localhost dev origins
  crossOriginOpenerPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
  originAgentCluster: false
}));

// Strip COOP on plain HTTP (non-localhost) — browser ignores it and logs a warning
app.use((req, res, next) => {
  if (req.secure || req.hostname === 'localhost') return next();
  const setHeader = res.setHeader.bind(res);
  res.setHeader = (name, value) => {
    if (String(name).toLowerCase() === 'cross-origin-opener-policy') return;
    return setHeader(name, value);
  };
  next();
});

// Enable CORS
app.use(cors({
  origin: [
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'http://192.168.1.8:5000' // Allow access from local network IP for testing
  ],
  credentials: true
}));

// Rate limiting — segmented so heavy public browsing of the vault never trips
// the strict cap that protects auth/mutations/admin.
// Strict limiter: auth (login/register/verify/recover), all mutations and admin.
const strictLimiter = rateLimit({
  windowMs: config.rateLimitWindow,
  max: config.rateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    res.status(options.statusCode).json({
      success: false,
      error: 'Too many requests — wait a moment and try again.'
    });
  }
});
// Admin limiter: panel polls outreach/WhatsApp status every few seconds.
const adminLimiter = rateLimit({
  windowMs: config.adminRateLimitWindow,
  max: config.adminRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    res.status(options.statusCode).json({
      success: false,
      error: 'Too many admin requests — wait a moment and try again.'
    });
  }
});
// Generous limiter: high-volume public discovery/vault reads.
const readLimiter = rateLimit({
  windowMs: config.readRateLimitWindow,
  max: config.readRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false
});

// Asesor IA (dev): el modelo redacta en CPU y tarda 30-50s, asi que tiene su
// propio cupo chico por IP para que nadie lo use como servicio gratis.
const aiLimiter = rateLimit({
  windowMs: config.rateLimitWindow,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({ success: false, error: 'Demasiadas consultas a la IA, esperá un momento.' });
  }
});

// True for the high-volume public discovery traffic that the vault grid fans
// out (listing, profile detail, reviews, specialties, locations, public status)
// plus the silent photo-click tracking. Everything else on /api stays strict.
function isHighVolumePublicRead(req) {
  const p = req.path;
  if (req.method === 'GET') {
    return (
      p.startsWith('/api/v1/professionals') ||
      p.startsWith('/api/v1/specialties') ||
      p.startsWith('/api/v1/locations') ||
      p.startsWith('/api/v1/public')
    );
  }
  if (req.method === 'POST' && /^\/api\/v1\/professionals\/[^/]+\/track-photo-click\/?$/.test(p)) {
    return true;
  }
  return false;
}

function isTwilioWebhook(req) {
  return req.method === 'POST' && req.path === '/api/v1/webhooks/twilio/whatsapp';
}

function isHealthCheck(req) {
  return req.method === 'GET' && req.path === '/api/v1/health';
}

function isAdminApi(req) {
  return req.path.startsWith('/api/v1/admin');
}

// Polls de estado del admin (2-10s). Devuelven estado en memoria, no son
// "accesos" reales; loguearlos escribe un doc en Mongo por tick y satura la
// base cuando el dashboard queda abierto.
function isNoisyPoll(req) {
  if (req.method !== 'GET') return false;
  return /^\/api\/v1\/admin\/(outreach\/bulk-(whatsapp|sms|email)\/status|whatsapp\/(drip|register)\/status|logs\/server)\/?$/.test(req.path);
}

app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  if (isTwilioWebhook(req) || isHealthCheck(req)) return next();
  if (isAdminApi(req)) return adminLimiter(req, res, next);
  return isHighVolumePublicRead(req)
    ? readLimiter(req, res, next)
    : strictLimiter(req, res, next);
});

// Access logging middleware
app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  if (req.path.includes('health') || req.path.includes('webhooks') || isNoisyPoll(req)) return next();
  const start = Date.now();
  const logData = {
    ip: getClientIp(req),
    userAgent: req.headers['user-agent']?.substring(0, 200),
    path: req.path,
    method: req.method
  };
  res.on('finish', () => {
    logData.status = res.statusCode;
    logData.duration = Date.now() - start;
    if (req.user) {
      logData.user = req.user._id;
      logData.email = req.user.email;
    }
    AccessLog.create(logData).catch(() => {});
  });
  next();
});

// SEO routes (must be registered before static files)
const seoController = require('./controllers/seoController');
const aiController = require('./controllers/aiController');
const { ACTIONS, ENVIRONMENTS, CATEGORIES, NIVELES, buildSeoLandingPage } = require('./utils/seoLandingPages');
const { buildServiceLandingPage, getAllServiceUrls } = require('./utils/seoServicePages');
app.get('/robots.txt', seoController.robotsTxt);
app.get('/sitemap.xml', seoController.sitemapXml);
app.get('/sitemap-KuraTe.xml', seoController.sitemapKuraTeXml);

// Rutas del fork original (sex-appeal): "acompañantes" era el directorio de
// perfiles. Quedaron indexables ("Acompañantes en CABA | KuraTe") y no tienen
// nada que ver con KuraTe. 410 Gone para que Google las saque del índice.
app.get('/acompanantes', (req, res) => res.status(410).send('Gone'));
app.get('/acompanantes/*splat', (req, res) => res.status(410).send('Gone'));

app.get('/perfil/:alias', seoController.renderProfilePage);
app.get('/sitemap-services.xml', seoController.getServiceSitemap);

// Redirect bogus paths Google is crawling (410 Gone or 301)
app.get('/home.html', (req, res) => res.redirect(301, '/hogar.html'));
app.get('/hogar/professionals', (req, res) => res.redirect(301, '/hogar.html'));
app.get('/professionals/search', (req, res) => res.redirect(301, '/hogar.html'));
app.get('/precios-aire-acondicionado', (req, res) => res.redirect(301, '/precios-aire-acondicionado.html'));
app.get('/avisos', (req, res) => res.redirect(301, '/avisos.html'));
app.get('/industria', (req, res) => res.redirect(301, '/entornos/industria'));
app.get('/casa-campo', (req, res) => res.redirect(301, '/entornos/campo'));
app.get('/professions', (req, res) => res.redirect(301, '/acciones'));
app.get('/hogar', (req, res) => res.redirect(301, '/hogar.html'));
app.get('/oficina', (req, res) => res.redirect(301, '/hogar.html'));
// /reparaciones index y /reparaciones/<provincia> tienen sus handlers más abajo.

// Redirect old heladera-con-freezer paths to heladera
app.get('/hogar/linea-blanca/heladera-con-freezer/:action', (req, res) => res.redirect(301, '/hogar/linea-blanca/heladera/' + req.params.action));

// SEO landing pages: actions, environments, categories
app.get('/acciones', async (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const topRated = await getTopRatedForSeo();
  const items = ACTIONS;
  const t = lang === 'en' ? { title: 'Services', desc: 'Find verified professionals for every service in Argentina.', searchCta: 'Find professionals', footer: '© 2026 KuraTe — Your fast and direct answer.' } : { title: 'Servicios', desc: 'Encontrá profesionales verificados para cada servicio en Argentina.', searchCta: 'Buscar profesionales', footer: '© 2026 KuraTe — Tu respuesta rápida y directa.' };
  const cards = items.map(a => {
    const aTitle = typeof a.title === 'object' ? (a.title[lang] || a.title.es) : a.title;
    const aDesc  = typeof a.description === 'object' ? (a.description[lang] || a.description.es) : a.description;
    return `<a href="/acciones/${a.slug}" style="text-decoration:none;background:#1a1a2e;border:1px solid #2a2a3e;border-radius:12px;padding:24px;display:block;transition:border-color 0.2s"><h2 style="color:#B8922E;font-size:1.3rem;margin:0 0 8px">${aTitle}</h2><p style="color:#999;font-size:0.95rem;margin:0;line-height:1.5">${aDesc}</p></a>`;
  }).join('\n');
  res.type('html').send(`<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.title} | KuraTe — ${lang === 'en' ? 'Verified professionals in Argentina' : 'Profesionales verificados en Argentina'}</title>
  <meta name="description" content="${t.desc}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="https://kurate.drsrv.net.ar/acciones${lang === 'en' ? '?lang=en' : ''}">
  <link rel="alternate" hreflang="es" href="https://kurate.drsrv.net.ar/acciones">
  <link rel="alternate" hreflang="en" href="https://kurate.drsrv.net.ar/acciones?lang=en">
  <link rel="alternate" hreflang="x-default" href="https://kurate.drsrv.net.ar/acciones">
  <meta property="og:title" content="${t.title} | KuraTe">
  <meta property="og:description" content="${t.desc}">
  <meta property="og:url" content="https://kurate.drsrv.net.ar/acciones${lang === 'en' ? '?lang=en' : ''}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="KuraTe">
  <meta property="og:image" content="https://kurate.drsrv.net.ar/images/reparacion.png">
  <meta name="theme-color" content="#B8922E">
  <meta name="color-scheme" content="dark">
  <link rel="sitemap" type="application/xml" href="/sitemap.xml">
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f0f1a;color:#e0e0e0;margin:0}
    .container{max-width:800px;margin:0 auto;padding:2rem 1.5rem}
    h1{color:#B8922E;font-size:2rem;margin-bottom:0.5rem}
    p{line-height:1.7;font-size:1.1rem;color:#ccc}
    .cards{display:grid;gap:16px;margin:2rem 0}
    footer{margin-top:3rem;padding-top:1.5rem;border-top:1px solid #333;color:#666;font-size:0.85rem;text-align:center}
    .lang-switch{position:fixed;top:12px;right:12px;z-index:100;display:flex;gap:4px}
    .lang-switch a{display:inline-block;padding:4px 8px;border-radius:4px;font-size:0.75rem;text-decoration:none;color:#ccc;background:rgba(255,255,255,0.1)}
    .lang-switch a.active{background:#B8922E;color:#fff}
  </style>
</head>
<body>
  <div class="lang-switch">
    <a href="/acciones" class="${lang === 'es' ? 'active' : ''}">ES</a>
    <a href="/acciones?lang=en" class="${lang === 'en' ? 'active' : ''}">EN</a>
  </div>
  <div class="container">
    <h1>${t.title}</h1>
    <p>${t.desc}</p>
    <div class="cards">${cards}</div>
    <footer>${t.footer}</footer>
  </div>
</body>
</html>`);
});
app.get('/acciones/:slug', async (req, res) => {
  const item = ACTIONS.find(a => a.slug === req.params.slug);
  if (!item) return res.status(404).send('Not found');
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const topRated = await getTopRatedForSeo();
  res.type('html').send(buildSeoLandingPage('action', item, lang, topRated));
});
app.get('/entornos', async (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const items = ENVIRONMENTS;
  const t = lang === 'en' ? { title: 'Environments', desc: 'Find verified professionals for every environment in Argentina.', footer: '© 2026 KuraTe — Your fast and direct answer.' } : { title: 'Entornos', desc: 'Encontrá profesionales verificados para cada entorno en Argentina.', footer: '© 2026 KuraTe — Tu respuesta rápida y directa.' };
  const cards = items.map(e => {
    const eTitle = typeof e.title === 'object' ? (e.title[lang] || e.title.es) : e.title;
    const eDesc  = typeof e.description === 'object' ? (e.description[lang] || e.description.es) : e.description;
    return `<a href="/entornos/${e.slug}" style="text-decoration:none;background:#1a1a2e;border:1px solid #2a2a3e;border-radius:12px;padding:24px;display:block"><h2 style="color:#B8922E;font-size:1.3rem;margin:0 0 8px">${eTitle}</h2><p style="color:#999;font-size:0.95rem;margin:0;line-height:1.5">${eDesc}</p></a>`;
  }).join('\n');
  res.type('html').send(`<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${t.title} | KuraTe</title><meta name="description" content="${t.desc}"><meta name="robots" content="index, follow">
<link rel="canonical" href="https://kurate.drsrv.net.ar/entornos${lang === 'en' ? '?lang=en' : ''}">
<link rel="alternate" hreflang="es" href="https://kurate.drsrv.net.ar/entornos"><link rel="alternate" hreflang="en" href="https://kurate.drsrv.net.ar/entornos?lang=en"><link rel="alternate" hreflang="x-default" href="https://kurate.drsrv.net.ar/entornos">
<meta name="theme-color" content="#B8922E"><meta name="color-scheme" content="dark">
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f0f1a;color:#e0e0e0;margin:0}.container{max-width:800px;margin:0 auto;padding:2rem 1.5rem}h1{color:#B8922E;font-size:2rem;margin-bottom:0.5rem}p{line-height:1.7;font-size:1.1rem;color:#ccc}.cards{display:grid;gap:16px;margin:2rem 0}footer{margin-top:3rem;padding-top:1.5rem;border-top:1px solid #333;color:#666;font-size:0.85rem;text-align:center}.lang-switch{position:fixed;top:12px;right:12px;z-index:100;display:flex;gap:4px}.lang-switch a{display:inline-block;padding:4px 8px;border-radius:4px;font-size:0.75rem;text-decoration:none;color:#ccc;background:rgba(255,255,255,0.1)}.lang-switch a.active{background:#B8922E;color:#fff}</style></head>
<body><div class="lang-switch"><a href="/entornos" class="${lang==='es'?'active':''}">ES</a><a href="/entornos?lang=en" class="${lang==='en'?'active':''}">EN</a></div>
<div class="container"><h1>${t.title}</h1><p>${t.desc}</p><div class="cards">${cards}</div><footer>${t.footer}</footer></div></body></html>`);
});
app.get('/entornos/:slug', async (req, res) => {
  const item = ENVIRONMENTS.find(e => e.slug === req.params.slug);
  if (!item) return res.status(404).send('Not found');
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const topRated = await getTopRatedForSeo();
  res.type('html').send(buildSeoLandingPage('environment', item, lang, topRated));
});
app.get('/categorias', async (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const items = CATEGORIES;
  const t = lang === 'en' ? { title: 'Categories', desc: 'Find verified professionals for every category in Argentina.', footer: '© 2026 KuraTe — Your fast and direct answer.' } : { title: 'Categorías', desc: 'Encontrá profesionales verificados para cada categoría en Argentina.', footer: '© 2026 KuraTe — Tu respuesta rápida y directa.' };
  const cards = items.map(c => {
    const cTitle = typeof c.title === 'object' ? (c.title[lang] || c.title.es) : c.title;
    const cDesc  = typeof c.description === 'object' ? (c.description[lang] || c.description.es) : c.description;
    return `<a href="/categorias/${c.slug}" style="text-decoration:none;background:#1a1a2e;border:1px solid #2a2a3e;border-radius:12px;padding:24px;display:block"><h2 style="color:#B8922E;font-size:1.3rem;margin:0 0 8px">${cTitle}</h2><p style="color:#999;font-size:0.95rem;margin:0;line-height:1.5">${cDesc}</p></a>`;
  }).join('\n');
  res.type('html').send(`<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${t.title} | KuraTe</title><meta name="description" content="${t.desc}"><meta name="robots" content="index, follow">
<link rel="canonical" href="https://kurate.drsrv.net.ar/categorias${lang === 'en' ? '?lang=en' : ''}">
<link rel="alternate" hreflang="es" href="https://kurate.drsrv.net.ar/categorias"><link rel="alternate" hreflang="en" href="https://kurate.drsrv.net.ar/categorias?lang=en"><link rel="alternate" hreflang="x-default" href="https://kurate.drsrv.net.ar/categorias">
<meta name="theme-color" content="#B8922E"><meta name="color-scheme" content="dark">
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f0f1a;color:#e0e0e0;margin:0}.container{max-width:800px;margin:0 auto;padding:2rem 1.5rem}h1{color:#B8922E;font-size:2rem;margin-bottom:0.5rem}p{line-height:1.7;font-size:1.1rem;color:#ccc}.cards{display:grid;gap:16px;margin:2rem 0}footer{margin-top:3rem;padding-top:1.5rem;border-top:1px solid #333;color:#666;font-size:0.85rem;text-align:center}.lang-switch{position:fixed;top:12px;right:12px;z-index:100;display:flex;gap:4px}.lang-switch a{display:inline-block;padding:4px 8px;border-radius:4px;font-size:0.75rem;text-decoration:none;color:#ccc;background:rgba(255,255,255,0.1)}.lang-switch a.active{background:#B8922E;color:#fff}</style></head>
<body><div class="lang-switch"><a href="/categorias" class="${lang==='es'?'active':''}">ES</a><a href="/categorias?lang=en" class="${lang==='en'?'active':''}">EN</a></div>
<div class="container"><h1>${t.title}</h1><p>${t.desc}</p><div class="cards">${cards}</div><footer>${t.footer}</footer></div></body></html>`);
});
// Nota: /categorias/:slug se registra mas abajo, junto a /niveles, para que el
// 301 de los niveles educativos funcione. Si se registrara aqui, Express lo usaria
// primero y devolveria 404 en vez de redirigir.

// Niveles educativos: raiz propia /niveles. Se separan de /categorias porque un
// nivel (primario, secundario, universitario) no es una rama tecnica como la linea
// blanca o el gas: mezclar ambas taxonomias en el mismo listado confunde.
// Las URLs /categorias/<nivel> que se publicaron antes redirigen con 301.
const EDUCACION_NIVEL_SLUGS = new Set(NIVELES.map(n => n.slug));
app.get('/niveles', async (req, res) => {
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const t = lang === 'en'
    ? { title: 'Education Levels', desc: 'Private lessons and tutoring for primary, secondary and university students.', footer: '© 2026 KuraTe — Your fast and direct answer.' }
    : { title: 'Niveles educativos', desc: 'Clases particulares y acompañamiento para primaria, secundario y universidad.', footer: '© 2026 KuraTe — Tu respuesta rápida y directa.' };
  const cards = NIVELES.map(n => {
    const nTitle = typeof n.title === 'object' ? (n.title[lang] || n.title.es) : n.title;
    const nDesc = typeof n.description === 'object' ? (n.description[lang] || n.description.es) : n.description;
    const nMaterias = (n.grupos || []).reduce((acc, g) => acc + g.materias.length, 0);
    return `<a href="/niveles/${n.slug}" style="text-decoration:none;background:#1a1a2e;border:1px solid #2a2a3e;border-radius:12px;padding:24px;display:block;transition:border-color 0.2s"><h2 style="color:#B8922E;font-size:1.3rem;margin:0 0 8px">${nTitle}</h2><p style="color:#999;font-size:0.95rem;margin:0 0 10px;line-height:1.5">${nDesc}</p><div style="color:#B8922E;font-size:0.85rem">${nMaterias} ${lang === 'en' ? 'subjects' : 'materias'}</div></a>`;
  }).join('\n');
  res.type('html').send(`<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${t.title} | KuraTe</title><meta name="description" content="${t.desc}"><meta name="robots" content="index, follow">
<link rel="canonical" href="https://kurate.drsrv.net.ar/niveles${lang === 'en' ? '?lang=en' : ''}">
<link rel="alternate" hreflang="es" href="https://kurate.drsrv.net.ar/niveles"><link rel="alternate" hreflang="en" href="https://kurate.drsrv.net.ar/niveles?lang=en"><link rel="alternate" hreflang="x-default" href="https://kurate.drsrv.net.ar/niveles">
<meta property="og:title" content="${t.title} | KuraTe"><meta property="og:description" content="${t.desc}"><meta property="og:url" content="https://kurate.drsrv.net.ar/niveles${lang === 'en' ? '?lang=en' : ''}">
<meta property="og:type" content="website"><meta property="og:site_name" content="KuraTe"><meta property="og:image" content="https://kurate.drsrv.net.ar/images/reparacion.png">
<meta name="theme-color" content="#B8922E"><meta name="color-scheme" content="dark"><link rel="sitemap" type="application/xml" href="/sitemap.xml">
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f0f1a;color:#e0e0e0;margin:0}.container{max-width:800px;margin:0 auto;padding:2rem 1.5rem}h1{color:#B8922E;font-size:2rem;margin-bottom:0.5rem}p{line-height:1.7;font-size:1.1rem;color:#ccc}.cards{display:grid;gap:16px;margin:2rem 0}footer{margin-top:3rem;padding-top:1.5rem;border-top:1px solid #333;color:#666;font-size:0.85rem;text-align:center}.lang-switch{position:fixed;top:12px;right:12px;z-index:100;display:flex;gap:4px}.lang-switch a{display:inline-block;padding:4px 8px;border-radius:4px;font-size:0.75rem;text-decoration:none;color:#ccc;background:rgba(255,255,255,0.1)}.lang-switch a.active{background:#B8922E;color:#fff}</style>
</head>
<body><div class="lang-switch"><a href="/niveles" class="${lang==='es'?'active':''}">ES</a><a href="/niveles?lang=en" class="${lang==='en'?'active':''}">EN</a></div>
<div class="container"><h1>${t.title}</h1><p>${t.desc}</p><div class="cards">${cards}</div><footer>${t.footer}</footer></div></body></html>`);
});
app.get('/niveles/:slug', async (req, res) => {
  const item = NIVELES.find(n => n.slug === req.params.slug);
  if (!item) return res.status(404).send('Not found');
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const topRated = await getTopRatedForSeo();
  res.type('html').send(buildSeoLandingPage('level', item, lang, topRated));
});
// 301 desde las URLs de nivel publicadas bajo /categorias antes de que existiera /niveles.
app.get('/categorias/:slug', async (req, res) => {
  const { slug } = req.params;
  if (EDUCACION_NIVEL_SLUGS.has(slug)) {
    const lang = req.query.lang === 'en' ? '?lang=en' : '';
    return res.redirect(301, `/niveles/${slug}${lang}`);
  }
  const item = CATEGORIES.find(c => c.slug === slug);
  // Slug de categoría inválido (p. ej. "electrohogar", que Google arma por
  // sinonimia): en vez de 404, redirigir al índice real de categorías.
  if (!item) return res.redirect(301, '/categorias');
  const lang = req.query.lang === 'en' ? 'en' : 'es';
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const topRated = await getTopRatedForSeo();
  res.type('html').send(buildSeoLandingPage('category', item, lang, topRated));
});

// Service landing pages: /servicios/reparar-heladera, /servicios/reparo-heladera, etc.
// Normaliza sinónimos de acción a su forma canónica antes de parsear.
const ACTION_SYNONYM_MAP = {
  // Todas las formas "reparar" → canónica reparar
  'arreglar': 'reparar',
  'arreglo': 'reparar',
  'arregla': 'reparar',
  'reparo': 'reparar',
  'repara': 'reparar',
  'reparacion': 'reparar',
  'reparación': 'reparar',
  'componer': 'reparar',
  // service
  'service': 'reparar',
  'servicio': 'reparar',
  'tecnico': 'reparar',
  'técnico': 'reparar',
  // instalar
  'instalo': 'instalar',
  'instala': 'instalar',
  'instalacion': 'instalar',
  'instalación': 'instalar',
  // mantener
  'mantenimiento': 'mantener',
  // revisar
  'revisión': 'revisar',
  'revision': 'revisar',
  'chequear': 'revisar',
  'verificar': 'revisar',
  'inspeccionar': 'revisar',
  // instalar variants
  'colocar': 'instalar',
  'montar': 'instalar',
  // sacar / desinstalar
  'sacar': 'reparar',
  'desinstalar': 'reparar',
  // comercial
  'venta': 'comprar',
  'vender': 'comprar'
};

function normalizeActionSlug(slug) {
  // slug viene como "arreglo-heladera" o "reparo-lavarropas"
  const parts = slug.split('-');
  if (parts.length < 2) return slug;
  const actionPart = parts[0];
  const rest = parts.slice(1).join('-');
  const canonical = ACTION_SYNONYM_MAP[actionPart];
  if (canonical && canonical !== actionPart) {
    return `${canonical}-${rest}`;
  }
  return slug;
}

// --- Resolver de URLs /servicios/ inventadas por Google -------------------
// Google genero decenas de variantes combinando una accion con el nombre de
// una profesion o categoria en vez de con un id de dispositivo del arbol:
// "reparar-plomeria" (plomeria es CATEGORIA), "reparar-impresoras" (el
// dispositivo es impresoras-domesticas), "reparar-pc-notebook" (es
// pcs-notebooks), "instalar-camaras-seguridad" (es camaras-ip). El sitio nunca
// las linkeo ni las puso en el sitemap, pero Search Console las marca 404.
// En vez de devolver 404 crudo, se redirigen 301 a su destino real (una
// landing de categoria, la accion canonica del dispositivo, o el buscador).
const SERVICE_TOPIC_KEYWORDS = [
  { keys: ['plomeria', 'canilla', 'canillas', 'griferia', 'inodoro', 'ducha', 'desagote'], target: '/categorias/plomeria' },
  { keys: ['gas', 'gasista', 'termotanque', 'calefon', 'caldera', 'estufa', 'estufas'], target: '/categorias/gas' },
  { keys: ['electricidad', 'electrico', 'electrica', 'tablero', 'iluminacion'], target: '/categorias/electricidad' },
  { keys: ['impresora', 'impresoras', 'notebook', 'notebooks', 'pc', 'pcs', 'computadora', 'computadoras', 'informatica', 'router'], target: '/categorias/informatica' },
  { keys: ['camara', 'camaras', 'seguridad', 'alarma', 'alarmas', 'cctv', 'control-acceso'], target: '/categorias/seguridad' },
  { keys: ['heladera', 'lavarropas', 'microondas', 'secarropa', 'lavavajilla', 'linea-blanca'], target: '/categorias/linea-blanca' },
  { keys: ['aire', 'acondicionado', 'calefactor', 'calefactores', 'clima', 'climatizacion'], target: '/categorias/clima' }
];

function resolveServiceSlugRedirect(rawSlug) {
  const { getDevices, ACTION_ALIASES } = require('./utils/seoServicePages');
  const { CATEGORIES } = require('./utils/seoLandingPages');

  const normalized = normalizeActionSlug(String(rawSlug || ''));
  const parts = normalized.split('-').filter(Boolean);
  if (parts.length < 2) return null;

  const actionToken = parts[0];
  const topic = parts.slice(1).join('-');

  // 1) El "topic" es una categoria valida → landing de esa categoria.
  if (CATEGORIES.some((c) => c.slug === topic)) return `/categorias/${topic}`;

  // 2) El "topic" es un dispositivo valido pero la accion no existe
  //    (p. ej. "disenar-hidromasajes-jacuzzis", "mejorar-termotanque-calefon")
  //    → usar la accion canonica "reparar" sobre ese dispositivo.
  if (getDevices().has(topic) && !ACTION_ALIASES[actionToken]) {
    return `/servicios/reparar-${topic}`;
  }

  // 2b) El "topic" no es un id exacto pero coincide con uno por tokens
  //    ("impresoras" → impresoras-domesticas, "pc-notebook" → pcs-notebooks).
  //    Se exige que TODOS los tokens del topic aparezcan en el id (plural
  //    flexible), asi "camaras-seguridad" no matchea "camaras-ip".
  if (!getDevices().has(topic)) {
    const topicTokens = topic.split('-').filter(Boolean);
    const singular = (t) => (t.length > 2 && t.endsWith('s') ? t.slice(0, -1) : t);
    if (topicTokens.length) {
      for (const [deviceId] of getDevices()) {
        const devTokens = deviceId.split('-').filter(Boolean).map(singular);
        if (topicTokens.every((t) => devTokens.includes(singular(t)))) {
          const action = ACTION_ALIASES[actionToken] ? actionToken : 'reparar';
          const target = `/servicios/${action}-${deviceId}`;
          if (target !== `/servicios/${rawSlug}` && target !== `/servicios/${normalized}`) return target;
        }
      }
    }
  }

  // 3) El "topic" menciona una palabra clave de categoria → esa categoria.
  const lower = topic.toLowerCase();
  for (const { keys, target } of SERVICE_TOPIC_KEYWORDS) {
    if (keys.some((k) => lower === k || lower.startsWith(`${k}-`) || lower.endsWith(`-${k}`) || lower.includes(`-${k}-`))) {
      return target;
    }
  }

  // 4) Sin coincidencia clara → el buscador (pagina real, evita el 404).
  return '/hogar.html';
}

// Landing nacional: /servicios/reparar-heladera
app.get('/servicios/:slug', (req, res) => {
  const { parseServiceSlug, buildServiceLandingPage, LOCATIONS, deviceUrlSlug, getDevices } = require('./utils/seoServicePages');
  const normalizedSlug = normalizeActionSlug(req.params.slug);
  const { actionSlug, deviceSlug, locationSlug } = parseServiceSlug(normalizedSlug);
  if (!actionSlug || !deviceSlug) {
    // Slug inventado por Google (p. ej. "reparar-plomeria"): en vez de 404 crudo,
    // redirigir 301 a su landing real (categoria, accion canonica o buscador).
    const resolved = resolveServiceSlugRedirect(req.params.slug);
    if (resolved && resolved !== `/servicios/${req.params.slug}`) return res.redirect(301, resolved);
    return res.status(404).send('Not found');
  }

  const urlDevice = deviceUrlSlug(getDevices().get(deviceSlug));

  // El canonical de las locales va con path ("/caba"), no con sufijo ("-caba").
  if (locationSlug && LOCATIONS[locationSlug]) {
    return res.redirect(301, `https://kurate.drsrv.net.ar/servicios/${actionSlug}-${urlDevice}/${locationSlug}`);
  }

  const page = buildServiceLandingPage(actionSlug, deviceSlug);
  if (!page) {
    const resolved = resolveServiceSlugRedirect(req.params.slug);
    if (resolved) return res.redirect(301, resolved);
    return res.status(404).send('Not found');
  }

  // Si el slug pedido no era el canónico (sinónimo de acción o id con acento),
  // redirigir 301 al canónico para no partir la señal SEO entre dos URLs.
  const canonicalSlug = `${actionSlug}-${urlDevice}`;
  if (req.params.slug !== canonicalSlug) {
    return res.redirect(301, `https://kurate.drsrv.net.ar/servicios/${canonicalSlug}`);
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('html').send(page.html);
});

// Landing local de SEO: /servicios/reparar-heladera/caba
app.get('/servicios/:slug/:location', (req, res) => {
  const { parseServiceSlug, buildServiceLocationLandingPage, LOCATIONS } = require('./utils/seoServicePages');
  const locationSlug = String(req.params.location || '').toLowerCase();
  if (!LOCATIONS[locationSlug]) return res.status(404).send('Not found');

  const normalizedSlug = normalizeActionSlug(req.params.slug);
  const { actionSlug, deviceSlug } = parseServiceSlug(normalizedSlug);
  if (!actionSlug || !deviceSlug) {
    const resolved = resolveServiceSlugRedirect(req.params.slug);
    if (resolved) return res.redirect(301, resolved);
    return res.status(404).send('Not found');
  }

  const page = buildServiceLocationLandingPage(actionSlug, deviceSlug, locationSlug);
  if (!page) return res.status(404).send('Not found');

  // 301 si el slug no era canónico (sinónimos o id con acento).
  const { deviceUrlSlug, getDevices } = require('./utils/seoServicePages');
  const canonicalSlug = `${actionSlug}-${deviceUrlSlug(getDevices().get(deviceSlug))}`;
  if (req.params.slug !== canonicalSlug) {
    return res.redirect(301, `https://kurate.drsrv.net.ar/servicios/${canonicalSlug}/${locationSlug}`);
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('html').send(page.html);
});

async function getTopRatedForSeo(){
  try{
    const { mergePublicListingFilter } = require('./utils/professionalVisibility');
    const Aviso = require('./models/Aviso');
    const Review = require('./models/Review');
    const filter = mergePublicListingFilter();
    // Only professionals with an active/expiring aviso
    const activeAvisoProfessionals = await Aviso.distinct('professional', { status: { $in: ['active', 'expiring'] } });
    filter._id = { $in: activeAvisoProfessionals };
    const pros = await User.find(filter).select('professionalProfile.alias professionalProfile.photos professionalProfile.location').limit(20).lean();
    if(!pros.length) return [];
    const ids = pros.map(p=>p._id);
    const agg = await Review.aggregate([{ $match:{professional:{$in:ids}}}, {$group:{_id:'$professional', avg:{$avg:'$rating'}, count:{$sum:1}}}]);
    const map={}; agg.forEach(r=> map[r._id.toString()]={avg:Math.round(r.avg*10)/10,count:r.count});
    pros.forEach(p=>{ const m=map[p._id.toString()]||{avg:0,count:0}; p._rating=m.avg; p._count=m.count; });
    pros.sort((a,b)=> b._rating - a._rating || b._count - a._count);
    return pros.slice(0,3).map(p=>({ alias:p.professionalProfile?.alias||'', photo:(p.professionalProfile?.photos&&p.professionalProfile.photos[0])||'', rating:p._rating||5.0, reviews:p._count||0, location: p.professionalProfile?.location ? [p.professionalProfile.location.neighborhood||p.professionalProfile.location.city,p.professionalProfile.location.province].filter(Boolean).join(', ') : '' }));
  }catch{ return []}
}

// Reparaciones por provincia — SEO para "reparaciones caba" etc.
app.get('/reparaciones', (req, res) => res.redirect(301, '/acciones/reparar'));
app.get('/reparaciones/:provinceSlug', async (req, res) => {
  const raw = (req.params.provinceSlug||'').toLowerCase();
  const mapProv = { 'caba':'CABA','capital-federal':'CABA','caba-provincia':'CABA','buenos-aires':'Buenos Aires','cordoba':'Córdoba' };
  const province = mapProv[raw] || raw.replace(/-/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
  const lang = req.query.lang==='en'?'en':'es';
  const item = ACTIONS.find(a=>a.slug==='reparar');
  if(!item) return res.status(404).send('Not found');
  // fetch pros in province for banner
  let topRated=[]; try{
    const { mergePublicListingFilter } = require('./utils/professionalVisibility');
    const Aviso = require('./models/Aviso');
    const filter = mergePublicListingFilter();
    filter['professionalProfile.location.province'] = { $regex: province, $options:'i' };
    // Only professionals with an active/expiring aviso
    const activeAvisoProfessionals = await Aviso.distinct('professional', { status: { $in: ['active', 'expiring'] } });
    filter._id = { $in: activeAvisoProfessionals };
    const pros = await User.find(filter).select('professionalProfile.alias professionalProfile.photos professionalProfile.location').limit(20).lean();
    const Review = require('./models/Review');
    const ids = pros.map(p=>p._id);
    const agg = ids.length ? await Review.aggregate([{ $match:{professional:{$in:ids}}}, {$group:{_id:'$professional', avg:{$avg:'$rating'}, count:{$sum:1}}}]) : [];
    const m={}; agg.forEach(r=>m[r._id.toString()]={avg:Math.round(r.avg*10)/10,count:r.count});
    pros.forEach(p=>{const mm=m[p._id.toString()]||{avg:0,count:0}; p._rating=mm.avg; p._count=mm.count;});
    pros.sort((a,b)=>b._rating-a._rating||b._count-a._count);
    topRated = pros.slice(0,6).map(p=>({ alias:p.professionalProfile?.alias||'', photo:(p.professionalProfile?.photos&&p.professionalProfile.photos[0])||'', rating:p._rating||5.0, reviews:p._count||0, location: p.professionalProfile?.location ? [p.professionalProfile.location.neighborhood||p.professionalProfile.location.city,p.professionalProfile.location.province].filter(Boolean).join(', ') : province }));
    if(!topRated.length) topRated = await getTopRatedForSeo();
  }catch{} 
  const title = lang==='en' ? `Repairs in ${province} | KuraTe` : `Reparaciones en ${province} | KuraTe`;
  const desc = lang==='en' ? `Verified repair technicians in ${province}. White goods, climate, gas and more.` : `Técnicos verificados para reparaciones en ${province}. Línea blanca, climatización, gas y más.`;
  const base = buildSeoLandingPage('action', {...item, title:{es:title,en:title}, description:{es:desc,en:desc}}, lang, topRated, `/reparaciones/${raw}`);
  // inject province-specific CTA search url
  const html = base.replace(`/hogar.html?accion=reparar`, `/hogar.html?accion=reparar&province=${encodeURIComponent(province)}`);
  res.setHeader('Cache-Control','public, max-age=3600');
  res.type('html').send(html);
});

// Favicon (browsers request /favicon.ico by default). Serve the real ICO
// generated from apk_white1.png; the SVG stays as a fallback.
app.get('/favicon.ico', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=2592000');
  const icoPath = path.join(__dirname, 'public', 'favicon.ico');
  if (fs.existsSync(icoPath)) {
    res.type('image/x-icon');
    return res.sendFile(icoPath);
  }
  res.type('image/svg+xml');
  return res.sendFile(path.join(__dirname, 'public', 'favicon.svg'));
});

// SEO: Add noindex to static HTML pages with query parameters
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (Object.keys(req.query).length === 0) return next();
  if (req.path.endsWith('.html')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  next();
});

// /index.html?specialty=env.cat.dev&province=X — CTAs viejos emitidos por los
// landings SEO (seoController). specialty va en formato punto y ninguna pagina
// lo lee: /index.html no filtra nada. Se reescribe al buscador real, que si
// consume service (formato slash) y provincia. Tambien cubre /?specialty=...
// porque nginx redirige /index.html -> / conservando el query string.
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path !== '/' && req.path !== '/index.html') return next();
  const { specialty, province } = req.query;
  if (!specialty || typeof specialty !== 'string') return next();
  const service = specialty.split('.').filter(Boolean).map(encodeURIComponent).join('/');
  if (!service) return next();
  let target = '/hogar.html?service=' + service;
  if (province) target += '&provincia=' + encodeURIComponent(String(province));
  res.redirect(301, target);
});

// Set static folder
// La politica de cache la gobierna nginx (default.conf) con locations dedicados.
// Aqui solo fijamos algo razonable por si el app se sirve directo (p.ej. :5001)
// sin pasar por nginx. Evitar 'no-store' en CSS/JS: obligaba a re-descargar
// ~1 MB en cada visita sin ganar nada.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.match(/\.(jpg|jpeg|png|gif|webp|svg|ico|css|js|mjs|woff2?)$/i)) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    } else if (filePath.match(/\.html$/i)) {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  }
}));

// APK download redirect — maps Google Play-style link to direct download
app.get('/play', (req, res) => {
  res.download(path.join(__dirname, 'public', 'app-debug.apk'), 'KuraTe.apk');
});
app.get('/store', (req, res) => {
  res.redirect(301, '/play');
});
app.get('/get-app', (req, res) => {
  res.redirect(301, '/play');
});

// --- Multer File Upload Configuration ---
const uploadsDir = path.join(__dirname, 'public', 'uploads', 'photos');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: storage,
  limits: { fieldSize: 100 * 1024 * 1024 } // 100MB limit to safely accept large Base64 arrays in req.body
});

// --- Matricula habilitante: almacenamiento PRIVADO ---
// Va fuera de /public a proposito: el titulo habilitante no se puede linkear.
// Solo se descarga via GET /professionals/matricula/:slug (dueno o admin).
const matriculaDir = path.join(__dirname, 'private', 'matriculas');
if (!fs.existsSync(matriculaDir)) {
  fs.mkdirSync(matriculaDir, { recursive: true });
}

const matriculaStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, matriculaDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'matricula-' + uniqueSuffix + path.extname(file.originalname).toLowerCase());
  }
});

const matriculaUpload = multer({
  storage: matriculaStorage,
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: function (req, file, cb) {
    const ok = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i.test(file.mimetype);
    cb(ok ? null : new Error('Solo se aceptan fotos (JPG/PNG/WEBP) o PDF de la matrícula.'), ok);
  }
});


// --- Global Guest Activity Tracker ---
// This logs every search and profile view made by non-logged-in users so you can data-mine their preferences
app.use((req, res, next) => {
  if (!(req.path.startsWith('/api/v1/') && req.method === 'GET')) {
    return next();
  }
  if (req.headers.authorization || req.cookies.token) {
    return next();
  }

  (async () => {
    try {
      const clientIp = getClientIp(req);
      const trustedAdmin = await isKnownAdminIp(clientIp);
      const adminIpLabel = trustedAdmin ? await resolveAdminIpLabel(clientIp) : null;
      const actorType = adminIpLabel === 'ho' ? 'admin_ho' : (trustedAdmin ? 'admin' : 'guest');

      ActivityLog.create({
        action: trustedAdmin ? 'admin_browsing' : 'guest_browsing',
        actorType,
        isGuest: !trustedAdmin,
        details: {
          path: req.path,
          query: req.query,
          adminIpLabel: adminIpLabel || undefined,
          trustedAdminIp: trustedAdmin || undefined
        },
        ipAddress: clientIp,
        userAgent: req.headers['user-agent']
      }).catch(err => console.error('Failed to log guest activity:', err.message));
    } catch (err) {
      console.error('Failed to evaluate admin IP for activity log:', err.message);
    }
    next();
  })();
});

// Mount routers
const authController = require('./controllers/authController');
const adminController = require('./controllers/adminController');
const adminReportController = require('./controllers/adminReportController');
const professionalController = require('./controllers/professionalController');
const feedbackController = require('./controllers/feedbackController');
const locationController = require('./controllers/locationController');
const transactionController = require('./controllers/transactionController');
const potentialProfessionalController = require('./controllers/potentialProfessionalController');
const outreachController = require('./controllers/outreachController');
const paymentController = require('./controllers/paymentController');
const specialtyController = require('./controllers/specialtyController');
const { protect, authorize } = require('./middleware/auth');

app.post('/api/v1/auth/register', upload.array('verificationDocuments', 3), authController.register);
app.post('/api/v1/auth/verify-email', authController.verifyEmail);
app.post('/api/v1/auth/resend-verification', authController.resendVerificationCode);
app.post('/api/v1/auth/login', authController.login);
app.post('/api/v1/auth/google', authController.googleAuth);
app.post('/api/v1/auth/google/complete-profile', protect, authController.completeGoogleProfile);
app.get('/api/v1/auth/check-email', authController.checkEmailRegistered);
app.post('/api/v1/auth/logout', authController.logout);
app.post('/api/v1/auth/guest-login', authController.guestLogin);
app.post('/api/v1/auth/forgotpassword', authController.forgotPassword);
app.put('/api/v1/auth/resetpassword', authController.resetPassword);

// Feedback Routes
app.post('/api/v1/feedback/request', feedbackController.requestFeedback);
app.post('/api/v1/feedback/submit', feedbackController.submitFeedback);
app.get('/api/v1/feedback/rating/:professionalId', feedbackController.getProfessionalRating);

// Location Routes (Public)
app.get('/api/v1/locations/provinces', locationController.getProvinces);
app.get('/api/v1/locations/provinces/name/:provinceName/cities', locationController.getCitiesByProvinceName);
app.get('/api/v1/locations/provinces/name/:provinceName/departments', locationController.getDepartmentsByProvinceName);
app.get('/api/v1/locations/provinces/:provinceId/sublocations', locationController.getSublocations);

// Código Postal Argentino (CPA) lookup — proxies Correo Argentino's public web service
const cpaController = require('./controllers/cpaController');
app.post('/api/v1/cpa/lookup', cpaController.lookup);

// Asesor IA — prototipo dev. Devuelve 404 si AI_ADVICE_ENABLED no esta, asi
// que en produccion estas rutas no existen.
app.get('/api/v1/ai/status', aiController.getStatus);
app.post('/api/v1/ai/advice', aiLimiter, aiController.ask);

// Services tree routes (Public)
const Service = require('./models/Service');
app.get('/api/v1/services', async (req, res) => {
  try {
    const { area } = req.query;
    const filter = {};
    if (area && area.trim()) filter.area = area.trim();
    const services = await Service.find(filter).sort({ area: 1, category: 1, device: 1 }).lean();
    const tree = {};
    for (const s of services) {
      if (!tree[s.area]) tree[s.area] = {};
      if (!tree[s.area][s.category]) tree[s.area][s.category] = [];
      tree[s.area][s.category].push({ device: s.device, brands: s.brands, path: s.path });
    }
    res.status(200).json({ success: true, data: tree });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/v1/services/brands', async (req, res) => {
  try {
    const { path } = req.query;
    if (!path) return res.status(400).json({ success: false, error: 'path required' });
    const service = await Service.findOne({ path }).lean();
    res.status(200).json({ success: true, data: service ? service.brands : [] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/v1/public/category-pricing', async (req, res) => {
  try {
    // Con cobros apagados devuelve ceros (no los precios guardados), para que
    // ningún pantallón siga mostrando tarifas de una plataforma gratuita.
    const config = await billingConfig.getBillingConfig();
    res.status(200).json({
      success: true,
      data: config.pricing,
      billingEnabled: config.enabled
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/v1/public/billing-config', billingConfigController.getPublicConfig);

// Copy listo para copiar y pegar en Instagram, Facebook, X y otros.
// No publica en las redes: solo entrega los textos centralizados.
app.get('/api/v1/public/social-copy', (req, res) => {
  res.status(200).json({ success: true, data: buildSocialCopy() });
});

app.get('/api/v1/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'UP',
    env: config.env,
    time: new Date().toISOString()
  });
});

// Professional Dashboard Routes (Private) - Must be declared before /:alias
app.get('/api/v1/professionals/me', protect, authorize('professional', 'admin'), async (req, res, next) => {
    try {
        const userId = req.user.id || req.user._id;
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ success: false, error: 'Professional not found' });

        const { resolvePhotosForClient } = require('./utils/photoUtils');
        const userObj = user.toObject();
        if (userObj.professionalProfile && userObj.professionalProfile.photos) {
            userObj.professionalProfile.photos = resolvePhotosForClient(userObj.professionalProfile.photos);
        }
        
        const billing = await billingConfig.getBillingConfig();
        const globalPricing = billing.pricing;
        // Sin cobros no hay ninguna tarifa que aceptar ni pago que hacer.
        const isReadyForTransactions = !billing.enabled
          || user.professionalProfile?.rateChangeAcknowledged !== false;

        let photoCount = 0;
        let whatsappcCount = 0;
        let callCount = 0;
        try {
            const Statistic = require('./models/Statistic');
            const statsAgg = await Statistic.aggregate([
                { $match: { professionalId: user._id } },
                { $group: {
                    _id: null,
                    photoCount: { $sum: "$photoCount" },
                    whatsappcCount: { $sum: "$whatsappcCount" },
                    callCount: { $sum: "$callCount" }
                }}
            ]);
            if (statsAgg.length > 0) {
                photoCount = statsAgg[0].photoCount || 0;
                whatsappcCount = statsAgg[0].whatsappcCount || 0;
                callCount = statsAgg[0].callCount || 0;
            }
        } catch (e) { console.error(e); }

        res.status(200).json({
            success: true,
            data: userObj,
            stats: { photoCount, whatsappcCount, callCount },
            globalPricing,
            billingEnabled: billing.enabled,
            paymentInstructions: billing.enabled ? undefined : null,
            isReadyForTransactions
        });
    } catch (err) { next(err); }
});
app.put('/api/v1/professionals/updateprofile', protect, authorize('professional'), upload.array('photos', 10), professionalController.updateProfile);
// Service Tree Routes (Hogar)
app.get('/api/v1/service-tree', professionalController.getServiceTree);
app.get('/api/v1/professions', professionalController.getProfessions);
app.put('/api/v1/professionals/professions', protect, authorize('professional'), professionalController.updateMyProfessions);
app.post('/api/v1/professionals/matricula', protect, authorize('professional'), matriculaUpload.single('matricula'), professionalController.uploadMatricula);
app.get('/api/v1/professionals/matricula/:slug', protect, professionalController.getMatricula);
app.get('/api/v1/professionals/matricula/:slug/padron', protect, authorize('admin'), professionalController.getMatriculaPadron);
app.put('/api/v1/professionals/matricula/:slug/verificar', protect, authorize('admin'), professionalController.reviewMatricula);
app.put('/api/v1/professionals/hogar/services', protect, authorize('professional'), professionalController.updateHogarServices);
app.put('/api/v1/hogar/payment', protect, authorize('professional'), professionalController.updateHogarPayment);
app.get('/api/v1/hogar/professionals', professionalController.getHogarProfessionals);
app.get('/api/v1/hogar/professionals/:id', professionalController.getHogarProfessionalById);
app.delete('/api/v1/professionals/me', protect, authorize('professional'), professionalController.deleteMyProfile);
app.post('/api/v1/professionals/resubmit-verification', protect, authorize('professional'), upload.array('verificationDocuments', 3), professionalController.resubmitVerification);
app.post('/api/v1/professionals/verification-documents', protect, authorize('professional'), upload.array('verificationDocuments', 3), professionalController.submitInitialVerification);
app.post('/api/v1/auth/set-password', protect, require('./controllers/authController').setPassword);
app.post('/api/v1/auth/change-password', protect, strictLimiter, require('./controllers/authController').changePassword);
app.put('/api/v1/professionals/acknowledge-rate', protect, authorize('professional'), professionalController.acknowledgeRateChange);
app.post('/api/v1/professionals/acknowledge-first-login', protect, authorize('professional'), professionalController.acknowledgeFirstLogin);
app.post('/api/v1/professionals/upload-receipt', protect, authorize('professional'), upload.single('receipt'), paymentController.uploadReceipt);
app.post('/api/v1/professionals/send-phone-code', protect, authorize('professional'), professionalController.sendPhoneCode);
app.post('/api/v1/professionals/verify-phone-code', protect, authorize('professional'), professionalController.verifyPhoneCode);
app.get('/api/v1/professionals/phone-code-status', protect, authorize('professional'), professionalController.getPhoneCodeStatus);

// Professional Public Routes
app.get('/api/v1/professionals', professionalController.getProfessionals);
app.get('/api/v1/professionals/search', professionalController.searchProfessionals);
app.get('/api/v1/professionals/specialties', professionalController.getSpecialties);
app.get('/api/v1/professionals/:alias', professionalController.getProfessionalByAlias);
app.get('/api/v1/specialties/users', specialtyController.getUsersBySpecialty);
app.post('/api/v1/professionals/:alias/track-photo-click', professionalController.trackDashboardPhotoClick);
app.get('/api/v1/professionals/:alias/whatsapp', professionalController.contactWhatsApp);
app.get('/api/v1/professionals/:alias/phone', professionalController.contactPhone);

// Review Routes
const reviewsController = require('./controllers/reviewsController');
app.get('/api/v1/professionals/:professionalId/reviews', reviewsController.getReviews);
app.post('/api/v1/professionals/:professionalId/reviews', protect, reviewsController.addReview);

// Aviso Routes
const avisoController = require('./controllers/avisoController');
app.get('/api/v1/avisos/public', avisoController.getPublicAvisos);
app.get('/api/v1/avisos/available-service-lines', protect, authorize('professional'), avisoController.getAvailableServiceLines);
app.get('/api/v1/avisos/mis-avisos', protect, authorize('professional'), avisoController.getMyAvisos);
app.get('/api/v1/avisos/expiring', protect, authorize('professional'), avisoController.getExpiringAvisos);
app.get('/api/v1/avisos/:id', avisoController.getAviso);
app.post('/api/v1/avisos', protect, authorize('professional'), avisoController.createAviso);
app.put('/api/v1/avisos/:id', protect, authorize('professional'), avisoController.updateAviso);
app.delete('/api/v1/avisos/:id', protect, authorize('professional'), avisoController.cancelAviso);
app.post('/api/v1/avisos/:id/payment', protect, authorize('professional'), upload.single('receipt'), avisoController.uploadPaymentReceipt);

// Admin Aviso Routes
app.get('/api/v1/admin/avisos', protect, authorize('admin'), avisoController.adminGetAllAvisos);
app.post('/api/v1/admin/avisos/:id/approve', protect, authorize('admin'), avisoController.adminApproveAviso);
app.post('/api/v1/admin/avisos/:id/reject', protect, authorize('admin'), avisoController.adminRejectAviso);
app.post('/api/v1/admin/avisos/:id/renew', protect, authorize('admin'), avisoController.adminRenewAviso);

// Click Tracking Routes
const clickTrackingController = require('./controllers/clickTrackingController');
app.post('/api/v1/track/:professionalId', clickTrackingController.trackClick);
app.get('/api/v1/stats/professional', protect, authorize('professional'), clickTrackingController.getProfessionalStats);
app.get('/api/v1/admin/stats', protect, authorize('admin'), clickTrackingController.getAdminStats);
app.get('/api/v1/admin/stats/semestral', protect, authorize('admin'), clickTrackingController.getSemestralReport);
app.get('/api/v1/admin/stats/anual', protect, authorize('admin'), clickTrackingController.getAnualReport);

// Reporte tecnico de performance e indexado (solo admin)
app.get('/api/v1/admin/reporte-performance', protect, authorize('admin'), adminReportController.reportePerformance);
app.post('/api/v1/admin/reporte-performance/explain', protect, authorize('admin'), adminReportController.explainBusqueda);

// Admin routes
app.get('/api/v1/admin/verifications/pending', protect, authorize('admin'), adminController.getPendingVerifications);
app.put('/api/v1/admin/verifications/:id', protect, authorize('admin'), adminController.verifyProfessional);
app.get('/api/v1/admin/payments/pending', protect, authorize('admin'), adminController.getPendingPayments);
app.put('/api/v1/admin/payments/:id/acknowledge', protect, authorize('admin'), adminController.acknowledgePayment);
app.post('/api/v1/admin/notify-rate-change', protect, authorize('admin'), professionalController.notifyRateChange);
app.get('/api/v1/admin/logs/filters', protect, authorize('admin'), adminController.getActivityLogFilters);
app.get('/api/v1/admin/logs', protect, authorize('admin'), adminController.getActivityLogs);
app.get('/api/v1/admin/access-logs', protect, authorize('admin'), async (req, res) => {
  try {
    const { page = 1, limit = 50, user, action, path: reqPath, from, to } = req.query;
    const query = {};
    if (user) query.user = user;
    if (action) query.action = action;
    if (reqPath) query.path = { $regex: reqPath, $options: 'i' };
    if (from || to) {
      query.timestamp = {};
      if (from) query.timestamp.$gte = new Date(from);
      if (to) query.timestamp.$lte = new Date(to);
    }
    const logs = await AccessLog.find(query)
      .sort({ timestamp: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit))
      .populate('user', 'email alias role');
    const total = await AccessLog.countDocuments(query);
    res.json({ success: true, data: logs, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
app.put('/api/v1/admin/professionals/:id', protect, authorize('admin'), adminController.updateProfessionalProfile);
app.delete('/api/v1/admin/professionals/:id', protect, authorize('admin'), adminController.deleteProfessional);
app.get('/api/v1/admin/professionals', protect, authorize('admin'), adminController.getAllProfessionals);
app.get('/api/v1/admin/professionals/:id', protect, authorize('admin'), adminController.getProfessionalById);
app.put('/api/v1/admin/users/:id/password', protect, authorize('admin'), strictLimiter, adminController.setUserPassword);
app.get('/api/v1/admin/users/lookup', protect, authorize('admin'), adminController.lookupUsers);
app.delete('/api/v1/admin/users/:id', protect, authorize('admin'), strictLimiter, adminController.purgeUser);
app.get('/api/v1/admin/outreach/invite-message', protect, authorize('admin'), potentialProfessionalController.getInviteMessage);
app.post('/api/v1/admin/outreach/bulk-whatsapp', protect, authorize('admin'), outreachController.startBulkWhatsApp);
app.post('/api/v1/admin/outreach/whatsapp/targeted', protect, authorize('admin'), outreachController.startTargetedWhatsApp);
app.get('/api/v1/admin/outreach/bulk-whatsapp/status', protect, authorize('admin'), outreachController.getBulkWhatsAppStatus);
app.post('/api/v1/admin/outreach/bulk-sms', protect, authorize('admin'), outreachController.startBulkSms);
app.post('/api/v1/admin/outreach/sms/targeted', protect, authorize('admin'), outreachController.startTargetedSms);
app.get('/api/v1/admin/outreach/bulk-sms/status', protect, authorize('admin'), outreachController.getBulkSmsStatus);
app.get('/api/v1/admin/potential-professionals', protect, authorize('admin'), potentialProfessionalController.getPotentialProfessionals);
// Estas dos van ANTES que '/:id': Express matchea en orden y un GET con query
// igual caeria en el handler de update.
app.get('/api/v1/admin/potential-professionals/invite-email', protect, authorize('admin'), potentialProfessionalController.getInviteEmail);
app.post('/api/v1/admin/potential-professionals/send-email', protect, authorize('admin'), potentialProfessionalController.sendEmailToSelected);
app.get('/api/v1/admin/outreach/bulk-email/status', protect, authorize('admin'), potentialProfessionalController.getEmailOutreachStatus);
app.post('/api/v1/admin/potential-professionals/unblock-batch', protect, authorize('admin'), potentialProfessionalController.unblockBatch);
app.put('/api/v1/admin/potential-professionals/:id', protect, authorize('admin'), potentialProfessionalController.updatePotentialProfessional);
app.post('/api/v1/admin/potential-professionals/block-phone', protect, authorize('admin'), potentialProfessionalController.blockPhone);
app.post('/api/v1/admin/notifications/mail/broadcast', protect, authorize('admin'), adminController.sendBroadcastEmail);
app.post('/api/v1/admin/notifications/mail/targeted', protect, authorize('admin'), adminController.sendTargetedEmail);

const whatsappController = require('./controllers/whatsappController');
const adminDeviceController = require('./controllers/adminDeviceController');
const twilioWebhookController = require('./controllers/twilioWebhookController');
const launchCurtainController = require('./controllers/launchCurtainController');
const supportController = require('./controllers/supportController');
const preRegistrationController = require('./controllers/preRegistrationController');
const interestNoteController = require('./controllers/interestNoteController');

app.get('/api/v1/public/launch-curtain', launchCurtainController.getPublicLaunchCurtainStatus);
app.get('/api/v1/public/interest-note-headlines', interestNoteController.listPublicHeadlines);

app.get('/api/v1/public/client-config', (req, res) => {
  res.status(200).json({
    success: true,
    data: {
      googleClientId: config.google?.clientId || process.env.GOOGLE_CLIENT_ID || ''
    }
  });
});

// APK version check — bump this when releasing a new APK build
const APP_VERSION = process.env.APP_VERSION || '1.0.0';
app.get('/api/v1/public/app-version', (req, res) => {
  res.status(200).json({ version: APP_VERSION });
});

// Terms acceptance deferred — re-enable POST /api/v1/terms/accept when legal flow ships
// const termsController = require('./controllers/termsController');
// app.post('/api/v1/terms/accept', termsController.acceptTerms);
const registrationTrackController = require('./controllers/registrationTrackController');
app.post('/api/v1/public/registration-track', registrationTrackController.trackRegistration);

// Support message queue
app.post('/api/v1/support', protect, authorize('professional'), supportController.createSupportMessage);
app.get('/api/v1/admin/support', protect, authorize('admin'), supportController.getSupportMessages);
app.put('/api/v1/admin/support/:id', protect, authorize('admin'), supportController.updateSupportMessage);

// Pre-registration flow (public ad posting)
app.post('/api/v1/public/pre-register', preRegistrationController.startPreRegistration);
app.post('/api/v1/public/pre-register/verify-phone', preRegistrationController.verifyPhone);
app.post('/api/v1/public/pre-register/verify-email', preRegistrationController.verifyEmail);
app.post('/api/v1/public/pre-register/verify-email-google', preRegistrationController.verifyEmailViaGoogle);
app.post('/api/v1/public/pre-register/resend-code', preRegistrationController.resendCode);
app.post('/api/v1/public/pre-register/scan-dni', preRegistrationController.scanDni);
app.post('/api/v1/public/pre-register/dni-manual', preRegistrationController.submitDniManual);
app.post('/api/v1/public/pre-register/complete', preRegistrationController.complete);
app.get('/api/v1/public/pre-register/status/:id', preRegistrationController.getStatus);

app.get('/api/v1/interest-notes', protect, authorize('professional', 'admin'), interestNoteController.listInterestNotes);
app.get('/api/v1/interest-notes/:id', protect, authorize('professional', 'admin'), interestNoteController.getInterestNote);
app.post('/api/v1/admin/interest-notes', protect, authorize('admin'), interestNoteController.createInterestNote);
app.put('/api/v1/admin/interest-notes/:id', protect, authorize('admin'), interestNoteController.updateInterestNote);
app.delete('/api/v1/admin/interest-notes/:id', protect, authorize('admin'), interestNoteController.deleteInterestNote);
app.get('/api/v1/admin/whatsapp/config', protect, authorize('admin'), whatsappController.getWhatsAppConfig);
app.put('/api/v1/admin/whatsapp/config', protect, authorize('admin'), whatsappController.updateWhatsAppPhone);
app.post('/api/v1/admin/whatsapp/register', protect, authorize('admin'), whatsappController.startWhatsAppRegistration);
app.get('/api/v1/admin/whatsapp/register/status', protect, authorize('admin'), whatsappController.getWhatsAppRegistrationStatus);
app.post('/api/v1/admin/whatsapp/drip/start', protect, authorize('admin'), whatsappController.startWhatsAppDrip);
app.post('/api/v1/admin/whatsapp/drip/stop', protect, authorize('admin'), whatsappController.stopWhatsAppDrip);
app.get('/api/v1/admin/whatsapp/drip/status', protect, authorize('admin'), whatsappController.getWhatsAppDripStatus);
app.get('/api/v1/admin/whatsapp/inbound', protect, authorize('admin'), whatsappController.listWhatsAppInbound);
app.post('/api/v1/admin/whatsapp/reply', protect, authorize('admin'), whatsappController.sendWhatsAppReply);

// Admin device-gated login (soft-MAC) management
app.get('/api/v1/admin/devices', protect, authorize('admin'), adminDeviceController.listDevices);
app.post('/api/v1/admin/devices', protect, authorize('admin'), adminDeviceController.registerDevice);
app.delete('/api/v1/admin/devices/:deviceId', protect, authorize('admin'), adminDeviceController.revokeDevice);
app.post('/api/v1/admin/devices/gate', protect, authorize('admin'), adminDeviceController.setDeviceGate);
// OJO: esta ruta NO puede volver a llamarse '/admin/logs'. Esa ya la monta
// adminController.getActivityLogs (logs de acceso) mas arriba, y Express
// resuelve la PRIMERA coincidencia: el visor del servidor recibiria el array
// de activitylogs en lugar de {lines,stats,...} y la UI mostraba
// "undefined linea(s) / buffer undefined/undefined".
app.get('/api/v1/admin/logs/server', protect, authorize('admin'), adminLogsController.getLogs);

// Twilio WhatsApp inbound — configure this URL on the Twilio WhatsApp sender.
app.post('/api/v1/webhooks/twilio/whatsapp', twilioWebhookController.handleWhatsAppInbound);
app.get('/api/v1/admin/launch-curtain', protect, authorize('admin'), launchCurtainController.getAdminLaunchCurtainConfig);
app.put('/api/v1/admin/launch-curtain', protect, authorize('admin'), launchCurtainController.updateLaunchCurtainConfig);
app.get('/api/v1/admin/billing-config', protect, authorize('admin'), billingConfigController.getAdminConfig);
app.put('/api/v1/admin/billing-config', protect, authorize('admin'), billingConfigController.updateAdminConfig);

if (process.env.NODE_ENV !== 'production') {
  const testingController = require('./controllers/testingController');
  app.post('/api/v1/testing/verify-user', testingController.forceVerifyUser);
}

app.get('/', (req, res) => {
  res.redirect('/index.html');
});

// SEO service pages: /hogar/linea-blanca/heladera/reparar etc.
// Must be AFTER all API routes to avoid catching /api/v1/... paths.
// Express no matchea distinto por cantidad de segmentos, así que la ruta
// opcional captura 1+/2+/3+/4+ y redirige las formas cortas a una landing
// válida en vez de devolver el 404 crudo "Cannot GET".
app.get('/:environment{/:category}{/:device}{/:action}', (req, res, next) => {
  const p = req.params;
  const segs = [p.environment, p.category, p.device, p.action].filter((s) => s != null);
  if (segs.length < 4) {
    // /<area>/<categoria>/<dispositivo> (3 seg) → primera acción de reparación
    if (p.category && p.device && !p.action) {
      return res.redirect(301, `/${p.environment}/${p.category}/${p.device}/reparar`);
    }
    // /<area>/<...> u otros 2 segmentos → buscador
    return res.redirect(301, '/hogar.html');
  }
  return seoController.handleServiceSeoPage(req, res, next);
});

// Always return JSON for API errors (prevents admin UI "Network Error" on HTML 502 pages).
app.use('/api', (err, req, res, next) => {
  const method = req.method || '?';
  const route = req.originalUrl || req.url || '?';
  const ip = getClientIp(req);
  appLogger.logError([
    `[API Error] ${method} ${route} -> ${err.status || 500} (ip ${ip})`,
    `${err.message || err}`,
    ...(err.stack ? String(err.stack).split('\n').slice(1, 6).map((l) => `  ${l.trim()}`) : [])
  ]);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    success: false,
    error: err.message || 'Server error'
  });
});

const PORT = config.port;

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nServer running in ${config.env} mode on port ${PORT}`);
  console.log(`Access the application at http://localhost:${PORT}\n`);
  if (!process.env.GOOGLE_CLIENT_ID && !config.google?.clientId) {
    console.warn('[Auth] GOOGLE_CLIENT_ID is not set — Google sign-in buttons will stay hidden on login/register.');
  }

  // Auto-reconnect the platform WhatsApp (Tulio) client from its saved session so
  // a restart/rebuild restores sending without a manual re-registration.
  try {
    const whatsappPlatformService = require('./services/whatsappPlatformService');
    if (whatsappPlatformService.isTwilioApiMode()) {
      console.log('[WhatsApp] Twilio WhatsApp API mode — no QR session required.');
    } else if (whatsappPlatformService.autoReconnectIfSessionSaved()) {
      console.log('[WhatsApp] Saved platform session found — reconnecting Tulio client in background...');
    } else {
      console.log('[WhatsApp] No saved platform session — register via the admin panel to link a number.');
    }
  } catch (err) {
    console.error('[WhatsApp] Auto-reconnect on startup failed:', err.message);
  }
});

// Log unhandled rejections without killing the process (admin/WhatsApp background tasks
// must not take down the whole API and cause nginx 502 for every route).
process.on('unhandledRejection', (err) => {
  console.error('[Unhandled Rejection]', err && err.message ? err.message : err);
});

// Background Task: Clean up expired guest accounts every hour
setInterval(async () => {
  try {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const result = await User.deleteMany({
      isAnonymous: true,
      createdAt: { $lt: twentyFourHoursAgo }
    });
    if (result.deletedCount > 0) {
      console.log(`[Cleanup] Purged ${result.deletedCount} expired guest sessions.`);
    }
  } catch (err) {
    console.error('[Cleanup Error]', err.message);
  }
}, 60 * 60 * 1000);

// Background Task: Send Trial Expiration Reminders (Runs every 24 hours)
setInterval(async () => {
  try {
    // Sin cobros no hay vencimiento de prueba que recordar.
    if (!(await billingConfig.isBillingEnabled())) return;

    // Find professionals whose trial ends between 3 and 4 days from now
    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const fourDaysFromNow = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    
    const expiringUsers = await User.find({
      role: 'professional',
      trialEndsAt: { $gte: threeDaysFromNow, $lt: fourDaysFromNow }
    });

    for (const user of expiringUsers) {
      await sendEmail({
        email: user.email,
        subject: 'KuraTe Platform - Your Free Trial is Expiring Soon',
        message: `Hello ${user.professionalProfile?.alias || 'Professional'},\n\nWe hope you are enjoying your welcome period on the KuraTe Platform!\n\nThis is a reminder that your 2-month free trial will expire in 3 days. To maintain your "Revealed" status and keep your profile visible to clients, please ensure your subscription payment is completed.\n\nThank you for being a Professional!`
      });
      console.log(`[Reminder] Sent trial expiration email to ${user.email}`);
    }
  } catch (err) {
    console.error('[Trial Reminder Error]', err.message);
  }
}, 24 * 60 * 60 * 1000);

// Mock WhatsApp notification sender
async function sendWhatsappNotification(phone, message) {
  console.log(`[WhatsApp Notification queued for ${phone}]:\n${message}`);
  // In a real environment, this would push to a queue consumed by whatsapp_outreach.js
}

// Helper to calculate active business days in current month, excluding vacation
function getActiveBusinessDaysCount(date, vacation) {
  let count = 0;
  const curDate = new Date(date.getFullYear(), date.getMonth(), 1);
  while (curDate <= date) {
    const dayOfWeek = curDate.getDay();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    
    let isVacation = false;
    if (vacation && vacation.startDate && vacation.endDate) {
      const vStart = new Date(vacation.startDate); vStart.setHours(0,0,0,0);
      const vEnd = new Date(vacation.endDate); vEnd.setHours(23,59,59,999);
      if (curDate >= vStart && curDate <= vEnd) isVacation = true;
    }

    if (!isWeekend && !isVacation) count++;
    curDate.setDate(curDate.getDate() + 1);
  }
  return count;
}

// Background Task: Billing, Invoices, and Suspensions Engine (Runs every 24 hours)
setInterval(async () => {
  try {
    // Modo gratuito: el código de facturación se conserva pero no se ejecuta.
    // El switch del admin lo vuelve a habilitar sin necesidad de redeploy.
    const billing = await billingConfig.getBillingConfig();
    if (!billing.enabled) return;

    const today = new Date();
    today.setHours(0,0,0,0);

    const globalPricing = billing.pricing;

    // Retrieve all active professionals subject to monthly charges
    const activeUsers = await User.find({
      role: 'professional',
      'professionalProfile.subscriptionStatus': 'active',
      'professionalProfile.paysMonthlyCharges': { $ne: false } // Only process those that pay
    });

    for (const user of activeUsers) {
      if (user.professionalProfile?.isEvaluationPeriod && user.professionalProfile.trialEndDate) {
        const trialEnd = new Date(user.professionalProfile.trialEndDate);
        if (today > trialEnd) {
          user.professionalProfile.isEvaluationPeriod = false;
          await user.save();
        }
      }

      const userActiveDays = getActiveBusinessDaysCount(today, user.professionalProfile.vacation);
      
      // Check if vacation JUST ended to send resumption notification
      if (user.professionalProfile.vacation && user.professionalProfile.vacation.endDate) {
        const vEnd = new Date(user.professionalProfile.vacation.endDate);
        vEnd.setHours(0,0,0,0);
        const dayAfterVacation = new Date(vEnd);
        dayAfterVacation.setDate(dayAfterVacation.getDate() + 1);
        
        if (today.getTime() === dayAfterVacation.getTime()) {
          await sendEmail({
            email: user.email,
            subject: 'KuraTe Platform - Vacation Period Ended',
            message: `Hello ${user.professionalProfile?.alias || 'Professional'},\n\nYour vacation period has concluded. Welcome back! All your profile counters and activities have resumed.`
          });
          const notifyNumber = resolveWhatsappNumber(user.professionalProfile);
          if (notifyNumber) {
            sendWhatsappNotification(notifyNumber, `Hello ${user.professionalProfile?.alias || 'Professional'}! 💎\n\nYour vacation period has concluded. Welcome back! All your profile counters and activities have resumed.`);
          }
        }
      }

      // 1. Invoice Generation (Runs safely on the LAST DAY of the month)
      const isLastDay = today.getDate() === new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
      const yyyyMm = `${today.getFullYear()}-${(today.getMonth() + 1).toString().padStart(2, '0')}`;
      const hasCurrentInvoice = user.professionalProfile.invoices?.some(inv => inv.billingMonth === yyyyMm);
      
      if (isLastDay && !hasCurrentInvoice) {
        const daysInMonth = today.getDate();
        let billableDays = daysInMonth;

        if (user.professionalProfile.subscriptionStatus === 'trial') {
          const trialEnd = new Date(user.professionalProfile.trialEndDate);
          const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
          const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0);

          if (trialEnd >= monthStart && trialEnd <= monthEnd) billableDays = monthEnd.getDate() - trialEnd.getDate();
          else if (trialEnd > monthEnd) billableDays = 0;
        }

        let vacationDaysInMonth = 0;
        if (user.professionalProfile.vacation && user.professionalProfile.vacation.startDate && user.professionalProfile.vacation.endDate) {
          const vStart = new Date(user.professionalProfile.vacation.startDate);
          const vEnd = new Date(user.professionalProfile.vacation.endDate);
          const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
          const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0);
          
          const overlapStart = new Date(Math.max(vStart, monthStart));
          const overlapEnd = new Date(Math.min(vEnd, monthEnd));
          if (overlapStart <= overlapEnd) vacationDaysInMonth = Math.ceil((overlapEnd - overlapStart) / (1000 * 60 * 60 * 24)) + 1;
        }
        vacationDaysInMonth = Math.min(vacationDaysInMonth, 15);

        billableDays -= vacationDaysInMonth;
        if (billableDays < 0) billableDays = 0;

        const amountToBill = calculateMonthlyInvoiceAmount(
          user.professionalProfile,
          globalPricing,
          today.getFullYear(),
          today.getMonth(),
          billableDays
        );

        if (amountToBill > 0) {
          user.professionalProfile.paymentReceiptUrl = undefined;
          user.professionalProfile.paymentProcessed = false;
          
          user.professionalProfile.invoices.push({ billingMonth: yyyyMm, amount: amountToBill, dueDate: new Date(today.getFullYear(), today.getMonth() + 1, 7), status: 'pending', lateFeeApplied: false });
          await user.save();
          
          await sendEmail({ email: user.email, subject: `KuraTe Platform - Invoice for ${yyyyMm}`, message: `Hello ${user.professionalProfile?.alias || 'Professional'},\n\nYour subscription fee for ${yyyyMm} is $${amountToBill} ARS.\n\nPlease upload your receipt within the first 5 business days of next month to avoid a late fee and suspension.\n\nThank you!` });
          const notifyNumber = resolveWhatsappNumber(user.professionalProfile);
          if (notifyNumber) sendWhatsappNotification(notifyNumber, `Hello ${user.professionalProfile?.alias || 'Professional'}! 💎\n\nYour invoice for ${yyyyMm} is ready. The amount due is $${amountToBill} ARS. Please upload your receipt in the dashboard within the first 5 business days to keep your profile active.\n\nThank you!`);
          const dueDate7 = new Date(today.getFullYear(), today.getMonth() + 1, 7);
          await smsNotifications.notifyDueDate(
            user,
            `$${amountToBill} ARS vence el ${String(dueDate7.getDate()).padStart(2, '0')}/${String(dueDate7.getMonth() + 1).padStart(2, '0')}`
          ).catch(() => {});
          console.log(`[Billing Engine] Generated invoice for ${user.email} - $${amountToBill}`);
        } else {
          user.professionalProfile.paymentProcessed = true;
          await user.save();
        }
      }

      // 2. Late Fee & Suspension Enforcement (After 5th Business Day, looking at PREVIOUS month's invoice)
      const prevMonthDate = new Date(today.getFullYear(), today.getMonth(), 0);
      const prevYyyyMm = `${prevMonthDate.getFullYear()}-${(prevMonthDate.getMonth() + 1).toString().padStart(2, '0')}`;

      if (userActiveDays > 5) {
        const hasReceipt = user.professionalProfile.paymentReceiptUrl && user.professionalProfile.paymentReceiptUrl.trim() !== '';
        const prevInvoice = user.professionalProfile.invoices.find(inv => inv.billingMonth === prevYyyyMm && inv.status === 'pending');
        
        if (!hasReceipt && prevInvoice && !prevInvoice.lateFeeApplied) {
          user.professionalProfile.subscriptionStatus = 'suspended';
          prevInvoice.amount = Math.round(prevInvoice.amount * 1.02); // Add 2% late interest
          prevInvoice.lateFeeApplied = true;
          
          await user.save();
          
          await sendEmail({
            email: user.email,
            subject: 'KuraTe Platform - Account Suspended (Late Payment)',
            message: `Hello ${user.professionalProfile?.alias || 'Professional'},\n\nYour profile has been temporarily removed from the public directory because we have not received your payment receipt within the first 5 active business days.\n\nA 2% late fee has been applied. Your new total balance for ${prevYyyyMm} is $${prevInvoice.amount} ARS.\n\nPlease upload your payment receipt to be reactivated.\n\nThank you.`
          });
          await smsNotifications.notifyDueDate(
            user,
            `tu cuenta fue suspendida por pago vencido (${prevYyyyMm}), saldo $${prevInvoice.amount} ARS con recargo`
          ).catch(() => {});
          console.log(`[Suspension Engine] Suspended ${user.email} and applied 2% late fee.`);
        }
      }
    }
  } catch (err) {
    console.error('[Billing Engine Error]', err.message);
  }
}, 24 * 60 * 60 * 1000);

// Background Task: Enforce Yearly Photo Upgrades (Runs every 24 hours)
setInterval(async () => {
  try {
    const oneYearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const inactiveUsers = await User.find({
      role: 'professional',
      'professionalProfile.lastPhotoUpdate': { $lt: oneYearAgo },
      verificationStatus: 'approved'
    });

    for (const user of inactiveUsers) {
      user.verificationStatus = 'pending';
      user.isVerified = false;
      await user.save();
      await sendEmail({
        email: user.email,
        subject: 'KuraTe Platform - Yearly Photo Update Required',
        message: `Hello ${user.professionalProfile?.alias || 'Professional'},\n\nIt has been over a year since you updated your photos on the platform. To maintain our standard of quality and ensure profiles are accurate, we require all professionals to update their pictures annually.\n\nYour profile has been temporarily hidden. Please log in to your dashboard and upload new photos to reactivate your profile.\n\nThank you for understanding!`
      });
      console.log(`[Yearly Photo Update] Suspended ${user.email} due to outdated photos.`);
    }
  } catch (err) {
    console.error('[Yearly Photo Update Error]', err.message);
  }
}, 24 * 60 * 60 * 1000);

// Background Task: Send feedback poll emails 7 days after contact
setInterval(async () => {
  try {
    const count = await feedbackController.processPendingFeedback();
    if (count > 0) console.log(`[Feedback] Sent ${count} poll email(s).`);
  } catch (err) {
    console.error('[Feedback Error]', err.message);
  }
}, 60 * 60 * 1000);

// Background Task: Check Aviso Expiry + Send Warnings (Runs every 12 hours)
setInterval(async () => {
  try {
    const avisoController = require('./controllers/avisoController');
    const result = await avisoController.checkExpiry();
    if (result.expired > 0 || result.warningsSent > 0) {
      console.log(`[Aviso Expiry] Expired: ${result.expired}, Warnings sent: ${result.warningsSent}`);
    }
  } catch (err) {
    console.error('[Aviso Expiry Error]', err.message);
  }
}, 12 * 60 * 60 * 1000);
