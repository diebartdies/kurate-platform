// KuraTe entry point
import { setupLandingPageAgeGate, initAuthForms } from './authFlows.js';
import { initBootstrap } from './bootstrap.js';
import { initSessionIdleTimeout, registerSessionCleanup } from './sessionIdle.js';
import { removeLaunchCurtain } from './launchCurtain.js';
import { applyBillingVisibility } from './billingConfig.js';

registerSessionCleanup(() => removeLaunchCurtain());

// Con cobros apagados se ocultan precios y medios de pago en todo el sitio.
applyBillingVisibility();

setupLandingPageAgeGate();
initAuthForms();
initBootstrap();
initSessionIdleTimeout();
