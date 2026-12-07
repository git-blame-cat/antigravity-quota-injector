import { initRuntime } from './runtime.js';
import { initCompatWindowFiles } from './compat-window-files.js';
import { startLifecycle } from './routing-lifecycle.js';

function bootAntigravityQuotaInjector(fromDcl = false) {
  if (!initRuntime(fromDcl, bootAntigravityQuotaInjector)) {
    return;
  }
  initCompatWindowFiles();
  startLifecycle();
}

bootAntigravityQuotaInjector(false);
