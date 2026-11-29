/**
 * Test del ocultamiento global de precios y medios de pago.
 *
 * Correr: node scripts/test-billing-visibility.mjs
 *
 * Verifica el flag del DOM (`data-billing-enabled`) y el CSS inyectado por
 * billingConfig.js, mas el cableado de las paginas y los huecos dinamicos.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
let passed = 0;
let failed = 0;

function check(name, condition) {
  if (condition) {
    passed++;
    console.log(`  OK  ${name}`);
  } else {
    failed++;
    console.error(`FAIL  ${name}`);
  }
}

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

// --- DOM mínimo y carga del módulo real -------------------------------------

const styleNodes = [];
function makeStyle() {
  return { id: '', textContent: '' };
}

globalThis.document = {
  documentElement: { dataset: {} },
  head: {
    appendChild(node) { styleNodes.push(node); }
  },
  getElementById(id) { return styleNodes.find(node => node.id === id) || null; },
  createElement(tag) { return tag === 'style' ? makeStyle() : { tagName: tag.toUpperCase() }; }
};

globalThis.fetch = async () => ({
  json: async () => ({ success: true, data: { enabled: false, pricing: {} } })
});

const billingSrc = read('public/js/billingConfig.js')
  .replace(
    "from './globals.js'",
    `from '${'data:text/javascript;charset=utf-8,' + encodeURIComponent('export const API_URL = "/api/v1";')}'`
  );
const tempModule = path.join(os.tmpdir(), `kurate-billing-config-${process.pid}.mjs`);
fs.writeFileSync(tempModule, billingSrc, 'utf8');
const billing = await import(pathToFileURL(tempModule).href);
fs.unlinkSync(tempModule);

check('arranca fail-closed (cobros ocultos)', document.documentElement.dataset.billingEnabled === 'false');
check('inyecta una sola hoja de estilos', styleNodes.length === 1 && styleNodes[0].id === 'KuraTe-billing-visibility');
check('el CSS oculta [data-billing-only] con cobros apagados',
  /html\[data-billing-enabled="false"\]\s*\[data-billing-only\]\s*\{\s*display:none !important;\s*\}/.test(styleNodes[0]?.textContent || ''));

billing.setBillingVisibility(true);
check('setBillingVisibility(true) repara todos los bloques', document.documentElement.dataset.billingEnabled === 'true');
billing.setBillingVisibility(false);
check('setBillingVisibility(false) los vuelve a ocultar', document.documentElement.dataset.billingEnabled === 'false');

await billing.applyBillingVisibility();
check('applyBillingVisibility respeta la respuesta del server (apagado)', document.documentElement.dataset.billingEnabled === 'false');
check('applyBillingVisibility no duplica la hoja de estilos', styleNodes.length === 1);

globalThis.fetch = async () => ({
  json: async () => ({ success: true, data: { enabled: true, pricing: {} } })
});
await billing.applyBillingVisibility();
check('applyBillingVisibility prende el flag sin recargar', document.documentElement.dataset.billingEnabled === 'true');

// --- entry points ------------------------------------------------------------

const appSrc = read('public/js/app.js');
const bootstrapSrc = read('public/js/i18nBootstrap.js');
const adminSrc = read('public/js/admin.js');

check('app.js aplica el flag', /applyBillingVisibility\(\)/.test(appSrc));
check('i18nBootstrap.js aplica el flag en paginas sin app.js',
  /applyBillingVisibility\(\)/.test(bootstrapSrc) && !/applyBillingVisibility\(\);[\s\S]*applyBillingVisibility\(\);[\s\S]*applyBillingVisibility\(\);/.test(bootstrapSrc));
check('avisos.html carga el flag (no tiene app.js ni i18nBootstrap)',
  /import \{ applyBillingVisibility \} from '\/js\/billingConfig\.js'/.test(read('public/avisos.html')));
check('el switch del admin actualiza el flag en caliente',
  /function syncBillingToggles\(enabled\)[\s\S]{0,220}setBillingVisibility\(on\)/.test(adminSrc));

// --- HTML estatico -----------------------------------------------------------

function count(rel, token) {
  return (read(rel).match(new RegExp(token, 'g')) || []).length;
}

check('profDashboard.html etiqueta sidebar, cobro, rate alert y modales',
  count('public/profDashboard.html', 'data-billing-only') >= 7);
check('hogar.html etiqueta el boton y el wizard', count('public/hogar.html', 'data-billing-only') >= 2);
check('hogar-detail.html etiqueta el boton y el wizard', count('public/hogar-detail.html', 'data-billing-only') >= 2);
check('avisos.html oculta los 4 precios de los filtros', count('public/avisos.html', 'class="env-price" data-billing-only') === 4);

for (const rel of ['public/hogar.html', 'public/hogar-detail.html']) {
  check(`${rel}: el wizard no se abre con cobros apagados`,
    /function openPaymentWizard\(\)\{if\(document\.documentElement\.dataset\.billingEnabled==='false'\)return;/.test(read(rel)));
}

const professionalSrc = read('public/js/professional.js');
check('professional.js oculta la tabla de precios de categorias',
  /min-width: 100%;" data-billing-only>[\s\S]{0,200}Category and Pricing Table/.test(professionalSrc));
check('professional.js no muestra el sidebar durante el render en modo gratuito',
  /dataset\.billingEnabled === 'false'\) return;[\s\S]{0,140}classList\.remove\('hidden'\)/.test(professionalSrc));

// --- huecos dinamicos --------------------------------------------------------

const avisosSrc = read('public/js/avisos.js');
check('avisos.js: "Subir pago" tambien se oculta en expirados',
  /showPayAgainBtn = billingEnabled &&/.test(avisosSrc));
check('avisos.js: no muestra precio ni "Pago subido" con cobros apagados',
  /\$\{billingEnabled \? \(a\.price/.test(avisosSrc)
  && /\$\{billingEnabled && a\.paymentReceiptUrl/.test(avisosSrc));
check('avisos.js: detalle sin Monto ni Comprobante con cobros apagados',
  /\$\{billingEnabled \? `<p><strong>Monto:/.test(avisosSrc)
  && /\$\{billingEnabled && a\.paymentReceiptUrl \? `<p><strong>Comprobante:/.test(avisosSrc));
check('avisos.js: el modal de pago no se abre con cobros apagados',
  /function openPagoModal\(avisoId, meta\) \{\s*if \(!billingEnabled\) return;/.test(avisosSrc));
check('avisos.js: el combo de entornos no muestra precios con cobros apagados',
  /\$\{billingEnabled \? ` — \$\$\{\(envPrices\[e\]/.test(avisosSrc));

console.log(`\n${passed} OK, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
