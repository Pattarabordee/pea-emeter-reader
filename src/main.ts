import './styles.css';
import { mountApp } from './ui/app';

export const version = '0.0.0';

// Asks the browser not to evict saved reads when the phone runs short of space; a no changes nothing.
if (typeof navigator !== 'undefined') void navigator.storage?.persist?.().catch(() => {});

// Guarded so the module is importable in non-DOM (node) tests.
const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (app) mountApp(app);
