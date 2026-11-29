/**
 * Tests de invitaciones y copy de redes: todo gratuito, sin rastros de
 * "primer mes gratis" ni de avisos pagos en los mensajes de captación.
 *
 *   node scripts/test-free-invites-copy.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const invite = require('../utils/professionalInviteMessage');
const { CORE_MESSAGE, buildSocialCopy } = require('../utils/socialCopy');
const { inviteSms } = require('../utils/smsTemplates');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
const fails = [];
function check(name, fn) {
  try { fn(); pass++; } catch (err) { fails.push(`${name}: ${err.message}`); }
}

const BANNED = /primer mes gratis|primer mes sin costo|primera mensualidad|publicar avisos es un servicio pago|después del mes gratis|aboná tu primera/i;

const messages = {
  'reply al que escribió': invite.buildStep2LaunchFeedbackReply('María'),
  'reply con link': invite.buildStep2OutreachReply('María'),
  'invitación WhatsApp': invite.buildProfessionalInviteMessage('María'),
  'cold step 1': invite.buildColdOutreachStep1Message('María'),
  'cold step 1 Meta-safe': invite.buildColdOutreachStep1MessageMetaSafe('María'),
  'whatsapp caption': invite.buildSanitizedWhatsAppCaption('María'),
  'SMS': inviteSms({ name: 'María' }),
  'template body': invite.getColdOutreachTemplateBodySample()
};

for (const [name, text] of Object.entries(messages)) {
  check(`${name}: no habla de mes gratis ni de pagos`, () => {
    assert.strictEqual(typeof text, 'string');
    assert.strictEqual(BANNED.test(text), false, `texto prohibido en: ${text.slice(0, 120)}`);
    assert.match(text, /gratis|gratuit/i);
  });
}

check('la invitación principal destaca gratuidad total y todos los entornos', () => {
  const text = invite.buildProfessionalInviteMessage('María');
  assert.match(text, /única plataforma completamente gratuita/i);
  assert.match(text, /todos los entornos/i);
  assert.match(text, /sin suscripción|no hay suscripción/i);
});

check('el SMS corto existe, es GSM-7 y trae el link', () => {
  const sms = inviteSms({ alias: 'María' });
  assert.match(sms, /KuraTe:/);
  assert.match(sms, /gratuita/i);
  assert.match(sms, /https?:\/\//);
  // GSM 03.38 permite las vocales acentuadas y ñ, pero no emojis ni otros scripts.
  assert.strictEqual(/[^\x00-\x7FáéíóúñÁÉÍÓÚÑ¿¡]/.test(sms), false, 'el SMS lleva caracteres fuera de GSM-7');
});

const social = buildSocialCopy();

check('el copy central tiene los 4 canales', () => {
  for (const key of ['instagram', 'facebook', 'x', 'other']) {
    assert.ok(social[key] && social[key].text, `falta ${key}`);
    assert.strictEqual(social[key].text.includes(CORE_MESSAGE), true, `${key} no tiene el mensaje núcleo`);
    assert.strictEqual(social[key].text.includes(social.registerUrl), true, `${key} no tiene el link`);
    assert.strictEqual(BANNED.test(social[key].text), false, `${key} tiene texto de pago viejo`);
  }
});

check('el copy de X respeta 280 caracteres', () => {
  assert.ok(social.x.text.length <= 280, `X tiene ${social.x.text.length} caracteres`);
});

check('los textos del admin y la home ya no anuncian primer mes gratis', () => {
  const files = [
    'controllers/potentialProfessionalController.js',
    'controllers/authController.js',
    'public/index.html',
    'public/js/i18n.js'
  ];
  // i18n conserva claves operativas del motor de cobro (se reactivan con el
  // switch), pero el CTA público y los correos de invitación no pueden decirlo.
  const ctaOnly = /primer mes sin costo|Registrate gratis — primer mes/i;
  for (const rel of files) {
    const source = read(rel);
    if (rel === 'public/js/i18n.js') {
      assert.strictEqual(ctaOnly.test(source), false, `${rel} sigue con el CTA viejo`);
    } else {
      assert.strictEqual(BANNED.test(source), false, `${rel} sigue con texto de pago viejo`);
    }
  }
});

check('el home usa la nueva frase del CTA en los 3 idiomas', () => {
  const html = read('public/index.html');
  const phrase = 'Registrate gratis — plataforma 100% gratuita, sin comisiones.';
  assert.ok(html.includes(phrase), 'falta la frase en el HTML');
  assert.ok(html.includes(phrase + "': 'Sign up free"), 'falta la traducción EN');
  assert.ok(html.includes(`dictZh['${phrase}']`), 'falta la traducción ZH');
});

console.log('\n=== Invitaciones y copy de redes ===\n');
if (fails.length) {
  console.log(`  FALLARON ${fails.length}:`);
  fails.forEach(f => console.log(`    x ${f}`));
  process.exit(1);
}
console.log(`  OK: ${pass} checks pasaron.`);
