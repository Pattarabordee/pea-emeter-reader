import './styles.css';
import { registerSW } from 'virtual:pwa-register';
import { mountApp } from './ui/app';
import { watchUpdates } from './ui/pwa';

export const version = '0.0.0';

// Asks the browser not to evict saved reads when the phone runs short of space; a no changes nothing.
if (typeof navigator !== 'undefined') void navigator.storage?.persist?.().catch(() => {});

// Guarded so the module is importable in non-DOM (node) tests.
const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (app) {
  if (typeof caches !== 'undefined') void caches.open('update-prompt').catch(() => {}); // tells public/sw-takeover.js that this version asks
  mountApp(app);
  watchUpdates(app, registerSW);
}
