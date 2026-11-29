import { API_URL } from './globals.js';

// Ocultamiento global de precios y medios de pago cuando los cobros están
// apagados. El código sigue en el DOM y vuelve a verse apenas el admin prende
// el switch (sin redeploy). Se inyecta el CSS desde JS porque avisos.html,
// hogar.html y hogar-detail.html no cargan style.css.
const VISIBILITY_STYLE_ID = 'KuraTe-billing-visibility';

function ensureVisibilityStyle() {
  if (document.getElementById(VISIBILITY_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = VISIBILITY_STYLE_ID;
  style.textContent = 'html[data-billing-enabled="false"] [data-billing-only]{display:none !important;}';
  document.head.appendChild(style);
}

// Fail-closed: hasta que llegue la respuesta del server, nada de cobros visible.
if (document.documentElement.dataset.billingEnabled !== 'true') {
  document.documentElement.dataset.billingEnabled = 'false';
}
ensureVisibilityStyle();

/** Actualiza el flag del DOM (lo usa el switch del admin en caliente). */
export function setBillingVisibility(enabled) {
  document.documentElement.dataset.billingEnabled = Boolean(enabled) ? 'true' : 'false';
}

/** Lee la config pública y aplica el flag global. Nunca lanza. */
export async function applyBillingVisibility() {
  const config = await loadBillingConfig();
  setBillingVisibility(config && config.enabled === true);
  return config;
}

function authHeaders(extra = {}) {
  const token = localStorage.getItem('token');
  const headers = { ...extra };
  // "Bearer null" hace que el server prefiera ese header y devuelva 401.
  if (token && token !== 'null' && token !== 'undefined') {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function readJson(res, fallbackMessage) {
  const data = await res.json();
  if (!data.success) throw new Error(data.error || fallbackMessage);
  return data.data;
}

/** Configuración pública: { enabled, pricing }. Nunca lanza: modo gratuito por defecto. */
export async function loadBillingConfig() {
  try {
    const res = await fetch(`${API_URL}/public/billing-config`, {
      credentials: 'include'
    });
    return await readJson(res, 'No se pudo leer la configuración de cobros');
  } catch {
    return { enabled: false, pricing: {} };
  }
}

export async function loadAdminBillingConfig() {
  const res = await fetch(`${API_URL}/admin/billing-config`, {
    headers: authHeaders(),
    credentials: 'include'
  });
  return readJson(res, 'No se pudo leer la configuración de cobros');
}

export async function saveBillingEnabled(enabled) {
  const res = await fetch(`${API_URL}/admin/billing-config`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    credentials: 'include',
    body: JSON.stringify({ enabled: Boolean(enabled) })
  });
  return readJson(res, 'No se pudo actualizar la configuración de cobros');
}
