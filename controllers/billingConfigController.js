/**
 * Switch global de cobros del panel de administración.
 * Con cobros apagados la plataforma es gratuita: no se factura, no se suspende
 * y los avisos nuevos se publican activos y sin precio.
 */
const { getBillingConfig, setBillingEnabled } = require('../utils/billingConfig');

exports.getPublicConfig = async (req, res) => {
  try {
    const config = await getBillingConfig();
    res.status(200).json({
      success: true,
      data: { enabled: config.enabled, pricing: config.pricing }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAdminConfig = async (req, res) => {
  try {
    res.status(200).json({ success: true, data: await getBillingConfig() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateAdminConfig = async (req, res) => {
  try {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'enabled debe ser true o false'
      });
    }

    const data = await setBillingEnabled(enabled);
    const extra = { avisosActivados: 0, profesionalesReactivados: 0 };

    if (!enabled) {
      // Al pasar a gratuito, nada debe quedar pendiente de pago ni suspendido.
      // No se revierte automáticamente al volver a prender los cobros: el motor
      // vuelve a facturar desde ese momento, como hacía siempre.
      const Aviso = require('../models/Aviso');
      const avisos = await Aviso.updateMany(
        { status: 'pending_payment' },
        { $set: { status: 'active', price: 0 } }
      );
      extra.avisosActivados = avisos.modifiedCount || 0;

      const User = require('../models/User');
      const users = await User.updateMany(
        { role: 'professional', 'professionalProfile.subscriptionStatus': 'suspended' },
        {
          $set: {
            'professionalProfile.subscriptionStatus': 'active',
            'professionalProfile.paymentProcessed': true
          }
        }
      );
      extra.profesionalesReactivados = users.modifiedCount || 0;
    }

    res.status(200).json({ success: true, data: { ...data, ...extra } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};
