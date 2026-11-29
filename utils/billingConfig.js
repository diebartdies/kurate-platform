/**
 * Configuración global de cobros.
 *
 * La plataforma es gratuita por defecto: si no hay un admin con
 * adminSettings.billing.enabled === true, TODO el código de facturación sigue
 * existiendo pero no se ejecuta. El switch se prende desde el panel de admin.
 *
 * Fail-closed: cualquier error devuelve "gratuito" para no cobrar de más.
 */
const User = require('../models/User');

const DEFAULT_PRICING = Object.freeze({
  verificados: 50000,
  Premium: 40000,
  Gold: 30000,
  Silver: 20000,
  Standard: 15000
});

const FREE_PRICING = Object.freeze({
  verificados: 0,
  Premium: 0,
  Gold: 0,
  Silver: 0,
  Standard: 0
});

function normalizeEnabled(value) {
  return value === true;
}

/** Precios efectivos: ceros cuando los cobros están apagados. */
function resolvePricing(enabled, adminPricing) {
  if (!normalizeEnabled(enabled)) return { ...FREE_PRICING };

  const source = adminPricing || {};
  const result = {};
  for (const category of Object.keys(DEFAULT_PRICING)) {
    const value = Number(source[category]);
    // 0 es válido (admin puede dejar una categoría gratuita); null/undefined/NaN
    // caen al default histórico. Ojo: acá no se usa `||` para no revivir un 0.
    result[category] = Number.isFinite(value) && value >= 0
      ? value
      : DEFAULT_PRICING[category];
  }
  return result;
}

async function getBillingConfig() {
  try {
    const admins = await User.find({ role: 'admin' })
      .select('adminSettings.pricing adminSettings.billing.enabled')
      .lean();

    const enabled = admins.some((admin) =>
      normalizeEnabled(admin?.adminSettings?.billing?.enabled)
    );
    const withPricing = admins.find((admin) => admin?.adminSettings?.pricing);

    return {
      enabled,
      pricing: resolvePricing(enabled, withPricing?.adminSettings?.pricing)
    };
  } catch (err) {
    console.error('[billingConfig] no se pudo leer la configuración:', err.message);
    return { enabled: false, pricing: { ...FREE_PRICING } };
  }
}

async function isBillingEnabled() {
  return (await getBillingConfig()).enabled;
}

/** Persiste el switch en TODOS los admins para que no haya dos fuentes de verdad. */
async function setBillingEnabled(enabled) {
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled debe ser booleano');
  }
  await User.updateMany(
    { role: 'admin' },
    { $set: { 'adminSettings.billing.enabled': enabled } }
  );
  return getBillingConfig();
}

module.exports = {
  DEFAULT_PRICING,
  FREE_PRICING,
  normalizeEnabled,
  resolvePricing,
  getBillingConfig,
  isBillingEnabled,
  setBillingEnabled
};
