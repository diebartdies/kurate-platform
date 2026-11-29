import { API_URL } from './globals.js';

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
