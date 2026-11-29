/**
 * Test del autocompletado de barrio en el panel profesional.
 *
 * Correr: node scripts/test-neighborhood-autofill.mjs
 *
 * No necesita Mongo ni navegador: usa un DOM mínimo y carga el módulo real
 * desde su código fuente para verificar las reglas de negocio.
 */
import fs from 'node:fs';
import path from 'node:path';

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

const src = fs.readFileSync(path.join(root, 'public/js/neighborhoodResolver.js'), 'utf8');
const { pickNeighborhood, autofillBarrioFromAddress } = await import(
  'data:text/javascript;charset=utf-8,' + encodeURIComponent(src)
);

// --- pickNeighborhood -------------------------------------------------------

check(
  'CABA: usa suburb como barrio',
  pickNeighborhood({ suburb: 'Palermo', city: 'CABA' }, 'CABA') === 'Palermo'
);
check(
  'CABA no confunde city con barrio',
  pickNeighborhood({ city: 'CABA' }, 'Ciudad Autónoma de Buenos Aires') === ''
);
check(
  'otras provincias toman neighbourhood',
  pickNeighborhood({ neighbourhood: 'Centro', city: 'Córdoba' }, 'Córdoba') === 'Centro'
);
check(
  'otras provincias NO usan city como barrio',
  pickNeighborhood({ city: 'Rosario' }, 'Santa Fe') === ''
);

// --- DOM mínimo -------------------------------------------------------------

function makeEl(tagName, value = '', options = []) {
  return {
    tagName: String(tagName).toUpperCase(),
    value,
    textContent: '',
    options,
    events: [],
    appendChild(option) { this.options.push(option); },
    dispatchEvent(event) { this.events.push(event.type); }
  };
}

function installDom(elements) {
  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    createElement: (tagName) => makeEl(tagName)
  };
}

const baseFields = () => ({
  upProvince: makeEl('select', 'CABA'),
  upCity: makeEl('select', '', [
    { value: 'Palermo', textContent: 'Palermo' },
    { value: 'Recoleta', textContent: 'Recoleta' }
  ]),
  upNeighborhood: makeEl('input', ''),
  upStreet: makeEl('input', 'Av. Santa Fe'),
  upStreetNumber: makeEl('input', '1234'),
  upPostCode: makeEl('input', '1060')
});

// --- autofillBarrioFromAddress ----------------------------------------------

{
  const fields = baseFields();
  installDom(fields);
  let query = null;
  globalThis.window = {
    geocodeAddress: async (args) => { query = args; return { lat: -34, lng: -58, address: { suburb: 'Palermo' } }; }
  };

  const barrio = await autofillBarrioFromAddress();
  check('CABA: asigna el barrio desde el geocodificador', barrio === 'Palermo' && fields.upCity.value === 'Palermo');
  check('CABA: dispara change para habilitar guardado', fields.upCity.events.includes('change'));
  check('CABA: pasa dirección + CPA al geocodificador',
    query?.street === 'Av. Santa Fe' && query?.number === '1234' && query?.postalCode === '1060');
}

{
  const fields = baseFields();
  fields.upProvince.value = 'Córdoba';
  fields.upCity.value = 'Córdoba';
  installDom(fields);
  globalThis.window = {
    geocodeAddress: async () => ({ lat: -31, lng: -64, address: { neighbourhood: 'Centro', city: 'Córdoba' } })
  };

  const barrio = await autofillBarrioFromAddress();
  check('provincias: escribe en el input de barrio', barrio === 'Centro' && fields.upNeighborhood.value === 'Centro');
  check('provincias: no sobrescribe la ciudad guardada', fields.upCity.value === 'Córdoba');
}

{
  const fields = baseFields();
  fields.upCity.value = 'Recoleta';
  installDom(fields);
  let called = false;
  globalThis.window = { geocodeAddress: async () => { called = true; return null; } };

  const barrio = await autofillBarrioFromAddress();
  check('no sobrescribe un barrio ya cargado', barrio === null && fields.upCity.value === 'Recoleta' && !called);
}

{
  const fields = baseFields();
  fields.upStreet.value = '';
  fields.upStreetNumber.value = '';
  fields.upPostCode.value = '';
  installDom(fields);
  let called = false;
  globalThis.window = { geocodeAddress: async () => { called = true; return null; } };

  const barrio = await autofillBarrioFromAddress();
  check('sin dirección ni CPA no consulta el geocodificador', barrio === null && !called);
}

{
  const fields = baseFields();
  installDom(fields);
  globalThis.window = { geocodeAddress: async () => ({ lat: -34, lng: -58, address: { city: 'CABA' } }) };

  const barrio = await autofillBarrioFromAddress();
  check('sin barrio en la respuesta deja el campo vacío', barrio === null && fields.upCity.value === '');
}

// --- cableado en los archivos que usan el resolver --------------------------

const helpersSrc = fs.readFileSync(path.join(root, 'public/js/helpers.js'), 'utf8');
const professionalSrc = fs.readFileSync(path.join(root, 'public/js/professional.js'), 'utf8');

check('initCpaAutofill acepta onCpaFilled', /initCpaAutofill\([^)]*onCpaFilled/.test(helpersSrc));
check('initCpaAutofill invoca el callback al calcular el CPA', /await onCpaFilled\(\)/.test(helpersSrc));
check('professional.js importa el resolver', /import \{ autofillBarrioFromAddress \}/.test(professionalSrc));
check('professional.js conecta el callback del CPA', /onCpaFilled:\s*\(\)\s*=>\s*autofillBarrioFromAddress\(\)/.test(professionalSrc));
check('professional.js resuelve el barrio al cargar el perfil',
  /bindProfessionalProfileForm\(\);[\s\S]{0,300}await autofillBarrioFromAddress\(\)/.test(professionalSrc));
check('geocodeAddress pide addressdetails y cachea',
  /format=jsonv2&addressdetails=1/.test(professionalSrc) && /geocodeCache\.set\(q, result\)/.test(professionalSrc));

console.log(`\n${passed} OK, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
