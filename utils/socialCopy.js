/**
 * Copy central para difundir KuraTe en redes sociales.
 *
 * Es la única fuente de verdad de los textos de Instagram, Facebook, X y
 * "otros". Se sirve desde /api/v1/public/social-copy y el panel de admin lo
 * muestra con botones para copiar/pegar (no hay publicación automática).
 *
 * Mensaje núcleo: única plataforma completamente gratuita para ofrecer
 * servicios profesionales y resolver problemas en todos los entornos.
 */
const { REGISTER_URL } = require('./professionalInviteMessage');

// El dominio configurado puede venir con mayúsculas; en un post se ve roto.
const LINK = String(REGISTER_URL || 'https://kurate.drsrv.net.ar/register.html')
  .replace(/^https?:\/\/[^/]+/i, (host) => host.toLowerCase());

const CORE_MESSAGE = 'La única plataforma completamente gratuita para ofrecer servicios profesionales y resolver problemas en todos los entornos.';

function buildSocialCopy() {
  return {
    core: CORE_MESSAGE,
    registerUrl: LINK,
    instagram: {
      label: 'Instagram',
      hint: 'Bio + caption. Los hashtags van al final del caption.',
      text: `✨ ${CORE_MESSAGE}

¿Un problema en casa, en la oficina, en tu pyme, en la industria o en la escuela? Acá encontrás profesionales verificados para resolverlo. 🏠🏢🏬🏭📚

✅ Publicar tu perfil y tus servicios no cuesta nada
✅ Sin comisiones, sin suscripción y sin pagos ocultos
✅ Contacto directo con clientes, sin intermediarios
✅ Perfiles verificados y búsqueda por zona

Registrate gratis en 2 minutos 👉 ${LINK}

#KuraTe #ServiciosProfesionales #PlataformaGratis #Hogar #Oficina #Pyme #Industria #Educación #ProfesionalesArgentina`
    },
    facebook: {
      label: 'Facebook',
      hint: 'Publicación de página o grupo. Tono conversacional.',
      text: `¿Sos profesional o necesitás uno? ${CORE_MESSAGE}

Publicá tu perfil, mostrá tus servicios y recibí consultas directas sin pagar nada: no hay suscripción, ni comisión por contacto, ni costo para publicar avisos.

🏠 Hogar · 🏢 Oficina · 🏬 Pyme · 🏭 Industria · 📚 Educación

Para profesionales: tu perfil, verificado y visible por zona.
Para clientes: encontrá quién resuelve tu problema y contactalo directamente.

Registrate gratis: ${LINK}`
    },
    x: {
      label: 'X',
      hint: 'Texto corto (<= 280 caracteres).',
      text: `${CORE_MESSAGE} 🏠🏢🏭📚 Sin comisiones, sin suscripción y sin pagos ocultos. Registrate gratis 👉 ${LINK}`
    },
    other: {
      label: 'Otros',
      hint: 'LinkedIn, Telegram, WhatsApp, newsletters o estados de redes.',
      text: `KuraTe

${CORE_MESSAGE}

Para profesionales: publicar tu perfil, mostrar tus servicios y recibir consultas es gratis. Sin comisiones, sin suscripciones y sin tarjeta de crédito.

Para clientes: buscar profesionales verificados por zona y especialidad también es gratis.

Cubrimos todos los entornos: hogar, oficina, pyme, industria y educación.

Probala: ${LINK}`
    }
  };
}

module.exports = { CORE_MESSAGE, buildSocialCopy };
