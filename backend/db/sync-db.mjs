import { runScheduledSyncWithRetries } from '../../src/lib/festo/auto-sync.ts';
import { getIncidentStore } from '../../src/lib/festo/database.ts';

const controller = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => controller.abort());
}

const store = getIncidentStore();
try {
  await runScheduledSyncWithRetries({ store, signal: controller.signal });
} finally {
  await store.close();
}
