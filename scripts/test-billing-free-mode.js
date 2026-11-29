/**
 * Tests de la política "plataforma gratuita hasta nuevo aviso".
 * Corre sin Mongo:
 *   node scripts/test-billing-free-mode.js
 *
 * Verifica que el switch apagado produzca precios 0, que un 0 no se reviva
 * como precio viejo, y que el código de facturación siga funcionando cuando
 * el admin vuelve a prender los cobros.
 */
const assert = require('assert');
const {
  DEFAULT_PRICING,
  FREE_PRICING,
  normalizeEnabled,
  resolvePricing
} = require('../utils/billingConfig');
const { calculateMonthlyInvoiceAmount } = require('../utils/categoryBilling');

let pass = 0;
const fails = [];

function check(name, fn) {
  try {
    fn();
    pass++;
  } catch (err) {
    fails.push(`${name}: ${err.message}`);
  }
}

check('el estado por defecto es gratuito (solo true habilita)', () => {
  assert.strictEqual(normalizeEnabled(undefined), false);
  assert.strictEqual(normalizeEnabled(null), false);
  assert.strictEqual(normalizeEnabled(false), false);
  assert.strictEqual(normalizeEnabled('true'), false);
  assert.strictEqual(normalizeEnabled(1), false);
  assert.strictEqual(normalizeEnabled(true), true);
});

check('con cobros apagados TODAS las categorías cuestan 0', () => {
  const pricing = resolvePricing(false, DEFAULT_PRICING);
  for (const category of Object.keys(DEFAULT_PRICING)) {
    assert.strictEqual(pricing[category], 0, `${category} no es 0`);
  }
  assert.notStrictEqual(pricing, FREE_PRICING, 'no se debe compartir el objeto congelado');
});

check('sin datos de admin también es gratuito', () => {
  const pricing = resolvePricing(undefined, undefined);
  assert.strictEqual(Object.values(pricing).every(v => v === 0), true);
});

check('con cobros prendidos se respetan los precios guardados', () => {
  const saved = { verificados: 99000, Premium: 88000, Gold: 77000, Silver: 66000, Standard: 55000 };
  assert.deepStrictEqual(resolvePricing(true, saved), saved);
});

check('un precio 0 guardado no se convierte en 15000', () => {
  const pricing = resolvePricing(true, { ...DEFAULT_PRICING, Standard: 0 });
  assert.strictEqual(pricing.Standard, 0);
  assert.strictEqual(pricing.Gold, 30000);
});

check('valores inválidos caen al default histórico', () => {
  const pricing = resolvePricing(true, { Premium: 'abc', Gold: -1 });
  assert.strictEqual(pricing.Premium, DEFAULT_PRICING.Premium);
  assert.strictEqual(pricing.Gold, DEFAULT_PRICING.Gold);
});

check('el motor no genera importes con precios en 0', () => {
  const profile = { quality: 'Gold', categoryChangeLog: [] };
  const free = resolvePricing(false, DEFAULT_PRICING);
  assert.strictEqual(calculateMonthlyInvoiceAmount(profile, free, 2026, 10, 31), 0);

  // Con cambios de categoría dentro del mes también debe dar 0.
  profile.categoryChangeLog = [{ changedAt: new Date(2026, 10, 10), fromQuality: 'Standard', toQuality: 'Premium' }];
  assert.strictEqual(calculateMonthlyInvoiceAmount(profile, free, 2026, 10, 31), 0);
});

check('el motor sigue facturando cuando el admin prende el switch', () => {
  const profile = { quality: 'Premium', categoryChangeLog: [] };
  const paid = resolvePricing(true, DEFAULT_PRICING);
  const amount = calculateMonthlyInvoiceAmount(profile, paid, 2026, 10, 30);
  assert.strictEqual(amount, DEFAULT_PRICING.Premium);
});

check('el prorrateo se conserva para el modo de cobros', () => {
  const profile = { quality: 'Gold', categoryChangeLog: [] };
  const paid = resolvePricing(true, DEFAULT_PRICING);
  const half = calculateMonthlyInvoiceAmount(profile, paid, 2026, 10, 15);
  assert.strictEqual(half, Math.round(DEFAULT_PRICING.Gold / 2));
});

console.log('\n=== Modo gratuito / switch de cobros ===\n');
if (fails.length) {
  console.log(`  FALLARON ${fails.length}:`);
  fails.forEach(f => console.log(`    x ${f}`));
  process.exit(1);
}
console.log(`  OK: ${pass} checks pasaron.`);
