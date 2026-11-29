const { REGISTER_URL } = require('./professionalInviteMessage');

function normalizeE164Digits(phone) {
  if (!phone) return '';
  return String(phone).replace(/\D/g, '');
}

function normalizeWhatsAppPhone(phone) {
  if (!phone) return '';
  const cleanPhone = normalizeE164Digits(phone);
  if (!cleanPhone) return '';
  if (!cleanPhone.startsWith('54')) return '549' + cleanPhone.replace(/^0+/, '');
  if (cleanPhone.startsWith('54') && !cleanPhone.startsWith('549')) return cleanPhone.slice(0, 2) + '9' + cleanPhone.slice(2);
  return cleanPhone;
}

function normalizeSmsPhone(phone) {
  const digits = normalizeWhatsAppPhone(phone);
  if (!digits) return '';
  return '+' + digits;
}

/**
 * Invitacion corta por SMS (GSM-7, sin emojis ni acentos para no pasar a UCS-2).
 * Antes smsTemplates.js importaba buildInviteSms de aca pero la funcion no
 * existia: cualquier envio por SMS terminaba en TypeError.
 */
function buildInviteSms({ name, alias } = {}) {
  const raw = (name || alias || '').trim();
  const greeting = raw ? `Hola ${raw}, ` : '';
  return `KuraTe: ${greeting}la unica plataforma gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos. Registrate sin costo: ${REGISTER_URL}`;
}

module.exports = { normalizeSmsPhone, buildInviteSms };
