const path = require('path');
const config = require('../config/appConfig');

const PUBLIC_URL = config.platform?.publicUrl || 'https://KuraTe.drsrv.net.ar';
const REGISTER_URL = config.platform?.registerUrl || `${PUBLIC_URL}/register.html`;

// WhatsApp contact (E.164 digits, no '+') leads can reply to. Contains no banned
// words, so it is safe to keep in the message text.
const WHATSAPP_CONTACT_URL = 'https://wa.me/5491178280156';

// Outreach drip image (PNG/JPG). Default outreach-logo.png uses the KuraTe
// wordmark (no "sex" in OCR text). Site pages use brand-logo.png separately.
// Overridable via WHATSAPP_DRIP_IMAGE.
const BRAND_IMAGE_PATH = process.env.WHATSAPP_DRIP_IMAGE
  || path.resolve(__dirname, '..', 'public', 'images', 'outreach-logo.png');

// Neutral outreach hostname (KuraTe alias — no "sex" substring). Same app as
// KuraTe.drsrv.net.ar; used for WhatsApp step-2 register links only.
function getOutreachAliasDomain() {
  const raw = (config.whatsappDrip?.aliasDomain || '').trim();
  if (!raw) return '';
  const host = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  // DNS no distingue mayusculas, pero un link con mayusculas se ve roto en el
  // mail y algunos clientes/antispam lo marcan. Normalizamos a minusculas.
  return host.toLowerCase();
}

function buildOutreachRegisterUrl() {
  const host = getOutreachAliasDomain();
  if (!host) return '';
  return `https://${host}/register.html?type=professional`;
}

/** Public HTTPS URL for outreach logo (Twilio template header / media messages). */
function getOutreachBrandImageUrl() {
  const explicit = (process.env.TWILIO_WHATSAPP_MEDIA_URL || config.sms?.whatsappMediaUrl || '').trim();
  if (explicit) return explicit.replace(/\/$/, '');

  const host = getOutreachAliasDomain();
  if (host) return `https://${host}/images/outreach-logo.png`;

  const base = (config.platform?.publicUrl || PUBLIC_URL).replace(/\/$/, '');
  return `${base}/images/outreach-logo.png`;
}

// Step 2a (manual reply after she answers step 1): thank + details — no link unless they ask.
function buildStep2LaunchFeedbackReply(alias) {
  const name = (alias && String(alias).trim()) || '';
  const greeting = name ? `¡Gracias por escribir, ${name}!` : '¡Gracias por escribir!';

  return `${greeting}

Leemos todas las respuestas — nos ayuda a armar la plataforma en el lanzamiento.

Si querés, contame un poco más (qué te preocupa o qué te gustaría ver). Cuando quieras sumarte, te paso el registro express por acá — es gratis, sin tarjeta ni débito automático.

Sin compromiso. 😊`;
}

// Step 2b (after interest or feedback): safe link on the KuraTe alias.
function buildStep2OutreachReply(alias) {
  const name = (alias && String(alias).trim()) || '';
  const greeting = name ? `¡Genial ${name}!` : '¡Genial!';
  const url = buildOutreachRegisterUrl();
  if (!url) {
    return `${greeting} Te cuento más por acá. ¿Querés que te explique cómo funciona el registro?`;
  }
  return `${greeting} Cuando quieras sumarte, acá tenés el registro express (2 minutos):

${url}

KuraTe es la única plataforma completamente gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos. No pedimos ningún medio de pago — ni tarjeta, ni Mercado Pago automático. Te ayudamos a completar fotos y perfil por acá.

Revisá Spam/Correo no deseado: te llega un código de 6 dígitos para activar el mail. Cualquier duda, respondeme. 😊`;
}

function normalizeE164Digits(phone) {
  if (!phone) return '';
  return String(phone).replace(/\D/g, '');
}

function normalizeWhatsAppPhone(phone) {
  if (!phone) return '';
  let cleanPhone = normalizeE164Digits(phone);
  if (!cleanPhone) return '';

  if (!cleanPhone.startsWith('54')) {
    cleanPhone = '549' + cleanPhone.replace(/^0+/, '');
  } else if (cleanPhone.startsWith('54') && !cleanPhone.startsWith('549')) {
    cleanPhone = cleanPhone.slice(0, 2) + '9' + cleanPhone.slice(2);
  }
  return cleanPhone;
}

/** Registration form: normalize E.164; Argentina gets mobile 9 after +54 when missing. */
function normalizeRegistrationMobilePhone(phone) {
  if (!phone) return '';
  const raw = String(phone).trim();
  const digits = normalizeE164Digits(raw);
  if (!digits) return raw;

  if (digits.startsWith('54') || raw.startsWith('+54')) {
    const normalized = normalizeWhatsAppPhone(raw);
    return normalized ? `+${normalized}` : raw;
  }

  return raw.startsWith('+') ? raw : `+${digits}`;
}

function buildProfessionalInviteMessage(alias) {
  const name = (alias && String(alias).trim()) || 'profesional';

  return `Hola ${name}

Te damos la bienvenida a KuraTe, la única plataforma completamente gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos.

KuraTe es tu perfil digital donde mostrar tus servicios, tu experiencia y tus datos de contacto. Sin comisiones ni intermediarios. Directo.

✅ 100% gratuita: no hay suscripción, ni pago por publicar, ni comisiones
✅ Perfiles verificados
✅ Sin tarjeta ni débito automático para registrarse
✅ Rotación justa entre todos los profesionales

Cubrimos todos los entornos: hogar, oficina, pyme, industria y educación. También salud, tecnología, belleza, eventos, transporte, cuidado de niños y mascotas, oficios, campo, arte y más.

Cuando quieras, registrate gratis en 2 minutos:
${REGISTER_URL}

Cualquier duda, respondé este mensaje.

— Equipo KuraTe`;
}

// Step 1 cold outreach (Twilio template watext_updated + web.js caption). {{1}} = alias in Meta template.
// Register URL is static in the template body (KuraTe alias — no "sex" substring).
function buildColdOutreachStep1Message(alias) {
  const name = (alias && String(alias).trim()) || 'hermosa';
  const registerUrl = buildOutreachRegisterUrl() || 'https://KuraTe.drsrv.net.ar/register.html?type=professional';

  return `Hola ${name} ✨
  
Estamos en el lanzamiento de KuraTe, la única plataforma completamente gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos. Ofrecemos:
  
✅ 100% gratuita: sin suscripción, ni pago por publicar, ni comisiones
✅ En las búsquedas, el orden es el resultado del algoritmo (proximidad a la dirección, opiniones, especialidades y matriculación), no hay rotación aleatoria ni quien paga para aparecer primero
✅ Perfiles verificados · contacto protegido
✅ No pedimos registrar ningún medio de pago — ni tarjeta, ni débito automático.
✅ Trabajamos con Google para garantizar seguridad, alta performance y indexación correcta
✅ Compatibles con W3C (HTML5) y WCAG 2.1 Nivel A
  
Si querés probarlo: ${registerUrl}`;
}

// Meta re-submission: text-only, no URL, no survey — higher approval rate for cold UTILITY/MARKETING.
// Register link stays in step-2 manual reply (buildStep2OutreachReply) and wa.me / inbox.
function buildColdOutreachStep1MessageMetaSafe(alias) {
  const name = (alias && String(alias).trim()) || 'hermosa';

  return `Hola ${name}

Estamos lanzando KuraTe, la única plataforma completamente gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos.

Publicá tu perfil gratis, sin comisiones y sin pedir tarjeta ni débito automático.

¿Querés saber más? Respondé a este mensaje.`;
}

/** Full body for drip preview / WebJS. */
function getColdOutreachTemplateBodySample() {
  return buildColdOutreachStep1MessageMetaSafe('María').replace('María', '{{1}}');
}

function buildSanitizedWhatsAppCaption(alias) {
  return buildColdOutreachStep1MessageMetaSafe(alias);
}

function buildWhatsAppUrl(phone, alias) {
  const cleanPhone = normalizeWhatsAppPhone(phone);
  if (!cleanPhone) return null;
  const text = encodeURIComponent(buildProfessionalInviteMessage(alias));
  return `https://wa.me/${cleanPhone}?text=${text}`;
}

module.exports = {
  PUBLIC_URL,
  REGISTER_URL,
  WHATSAPP_CONTACT_URL,
  BRAND_IMAGE_PATH,
  getOutreachAliasDomain,
  buildOutreachRegisterUrl,
  getOutreachBrandImageUrl,
  buildColdOutreachStep1Message,
  buildColdOutreachStep1MessageMetaSafe,
  getColdOutreachTemplateBodySample,
  buildStep2LaunchFeedbackReply,
  buildStep2OutreachReply,
  normalizeE164Digits,
  normalizeWhatsAppPhone,
  normalizeRegistrationMobilePhone,
  buildProfessionalInviteMessage,
  buildSanitizedWhatsAppCaption,
  buildWhatsAppUrl
};
