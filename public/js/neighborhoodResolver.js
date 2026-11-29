/**
 * Completa el barrio del perfil profesional cuando el campo está vacío.
 *
 * Se usa al cargar el panel: con la dirección (calle + número), el CPA ya
 * calculado y la provincia se pide el barrio al geocodificador que ya usa el
 * formulario para lat/lng. Nunca inventa un barrio: si el geocodificador no
 * devuelve uno, deja el campo como estaba para que el usuario lo complete.
 */

const normalize = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .trim();

function isCaba(province) {
  const p = normalize(province);
  return p === 'caba'
    || p.startsWith('ciudad autonoma')
    || p.includes('capital federal');
}

/**
 * Extrae el barrio del objeto `address` de Nominatim.
 * En CABA `suburb` suele ser el barrio; en el resto del país se prefiere
 * neighbourhood/quarter y NO se usa `city` para no confundir localidad con
 * barrio.
 */
export function pickNeighborhood(address = {}, province = '') {
  const source = address && typeof address === 'object' ? address : {};
  const keys = isCaba(province)
    ? ['neighbourhood', 'suburb', 'quarter', 'city_district', 'borough']
    : ['neighbourhood', 'suburb', 'quarter'];

  for (const key of keys) {
    const value = String(source[key] || '').trim();
    if (value) return value;
  }
  return '';
}

/**
 * Busca el barrio y lo escribe en el campo correspondiente.
 * En CABA el campo de barrio es el select `cityId`; en otras provincias es el
 * input `neighborhoodId`. Devuelve el barrio asignado o null si no lo pudo
 * resolver.
 */
export async function autofillBarrioFromAddress({
  provinceId = 'upProvince',
  cityId = 'upCity',
  neighborhoodId = 'upNeighborhood',
  streetId = 'upStreet',
  numberId = 'upStreetNumber',
  postCodeId = 'upPostCode'
} = {}) {
  const provinceEl = document.getElementById(provinceId);
  const province = provinceEl ? provinceEl.value : '';
  const barrioEl = document.getElementById(isCaba(province) ? cityId : neighborhoodId);
  if (!barrioEl || String(barrioEl.value || '').trim()) return null;

  const street = String(document.getElementById(streetId)?.value || '').trim();
  const number = String(document.getElementById(numberId)?.value || '').trim();
  const postalCode = String(document.getElementById(postCodeId)?.value || '').trim();
  // Sin dirección ni CPA no hay nada fiable para geocodificar.
  if (!street && !number && !postalCode) return null;

  // `window.geocodeAddress` ya hace la llamada a Nominatim y la cachea.
  if (typeof window.geocodeAddress !== 'function') return null;

  const geo = await window.geocodeAddress({
    street,
    number,
    postalCode,
    province,
    city: isCaba(province) ? '' : String(document.getElementById(cityId)?.value || ''),
    neighborhood: ''
  });
  const barrio = pickNeighborhood(geo && geo.address, province);
  if (!barrio) return null;

  if (barrioEl.tagName === 'SELECT') {
    let option = Array.from(barrioEl.options || [])
      .find((opt) => normalize(opt.value) === normalize(barrio));
    if (!option) {
      option = document.createElement('option');
      option.value = barrio;
      option.textContent = barrio;
      barrioEl.appendChild(option);
    }
    barrioEl.value = option.value;
  } else {
    barrioEl.value = barrio;
  }

  // Avisa al formulario para que se vea el botón de guardar cambios.
  barrioEl.dispatchEvent(new Event('change', { bubbles: true }));
  return barrio;
}
