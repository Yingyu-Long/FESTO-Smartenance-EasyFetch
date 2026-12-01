import { errorMessage, FestoClient, FestoError, collectRepairs } from './client.ts';
import { BulkExportUnsupported } from './bulk-export.ts';
import {
  accountKeyForVerifiedToken,
  getIncidentStore,
  type IncidentStore,
  type MachineSyncMeta,
  type SyncRunProgressUpdate,
} from './database.ts';
import { isIncidentState, UUID } from './shared.ts';
import type { Filters, Incident, Machine, MachineIncidents, Progress, SyncDiffStats, SyncResult } from './types.ts';

export function validateSnapshot(incidents: Incident[], machineId: string) {
  const seen = new Set<string>(), tasks = new Set<string>();
  for (const incident of incidents) {
    if (!incident || !UUID.test(incident.id) || seen.has(incident.id) ||
        incident.machineId !== machineId || (incident.type && incident.type !== 'Incident') ||
        !isIncidentState(incident.state) || incident.repairTasks === undefined ||
        (incident.repairTasks !== null && !Array.isArray(incident.repairTasks)))
      throw new FestoError('The incident details are invalid. The query stopped to avoid missing tasks.');
    seen.add(incident.id);
    for (const task of incident.repairTasks ?? []) {
      if (!task || !UUID.test(task.id) || tasks.has(task.id) ||
          typeof task.createdAt !== 'string' || !Number.isFinite(Date.parse(task.createdAt)) ||
          !/(Z|[+-]\d{2}:\d{2})$/i.test(task.createdAt))
        throw new FestoError('A repair task has an invalid ID or creation time and cannot be filtered reliably.');
      tasks.add(task.id);
    }
  }
}

// Reads a complete, unfiltered machine snapshot. Never persist only the rows
// matching the user's dates or status: later queries may need other records.
export class MachineLoader {
  private bulkAvailable = true;
  async load(client: FestoClient, machine: Machine, report: (message: string) => void): Promise<Omit<MachineIncidents, 'syncedAt'>> {
    client.throwIfAborted();
    if (this.bulkAvailable) {
      try {
        const incidents = await client.bulkIncidents(machine.id);
        validateSnapshot(incidents, machine.id);
        return { incidents, source: 'bulk' };
      } catch (error) {
        client.throwIfAborted();
        const serverFailure = error instanceof FestoError && [500, 502, 503, 504].includes(error.upstreamStatus ?? 0);
        if (!(error instanceof BulkExportUnsupported) &&
            !(error instanceof FestoError && [403, 404].includes(error.status)) && !serverFailure) throw error;
        if (error instanceof FestoError) this.bulkAvailable = false;
        report(serverFailure ? `Bulk export failed (${error.upstreamStatus}). Using the standard query.`
          : 'Bulk export unavailable for this machine. Using the standard query.');
      }
    }
    const incidents: Incident[] = [];
    for await (const page of client.pages<Incident>('/incidents', { machineId: machine.id }, 1000)) {
      for (let offset = 0; offset < page.length; offset += 3) {
        const batch = await Promise.all(page.slice(offset, offset + 3).map(async (log) => {
          if (log.machineId !== machine.id)
            throw new FestoError('Festo returned an incident for a different machine. The query was stopped.');
          if (log.type && log.type !== 'Incident') return null;
          const detail = await client.get(`/incidents/${encodeURIComponent(log.id)}`) as Incident;
          if (!detail || detail.id !== log.id || (detail.machineId && detail.machineId !== machine.id))
            throw new FestoError('The incident details are invalid. The query stopped to avoid missing tasks.');
          return { ...detail, machineId: machine.id, logNumber: detail.logNumber ?? detail.number ?? log.number };
        }));
        client.throwIfAborted();
        incidents.push(...batch.filter((i): i is NonNullable<typeof i> => i !== null));
        report(`Loading complete machine data: ${incidents.length} incidents read.`);
      }
    }
    validateSnapshot(incidents, machine.id);
    return { incidents, source: 'standard' };
  }
}

export async function readThroughMachine(
  store: IncidentStore, account: string, client: FestoClient, loader: MachineLoader, machine: Machine,
  refresh: boolean, report: (message: string) => void, signal?: AbortSignal,
): Promise<MachineIncidents & { diff?: SyncDiffStats }> {
  signal?.throwIfAborted();
  client.throwIfAborted();
  if (!refresh) {
    const cached = await store.read(account, machine.id);
    if (cached) {
      validateSnapshot(cached.incidents, machine.id);
      report(`Reading database for ${machine.name || machine.id}…`);
      return { ...cached, source: 'database' };
    }
  }
  const revision = await store.revision();
  report(`Updating database for ${machine.name || machine.id}…`);
  const fresh = await loader.load(client, machine, report);
  signal?.throwIfAborted();
  client.throwIfAborted();
  const stats = await store.replace(account, machine, fresh.incidents, revision, signal);
  // Read the committed snapshot: a newer concurrent sync may have won.
  const saved = await store.read(account, machine.id);
  if (!saved) throw new FestoError('The database snapshot is incomplete. Please sync again.', 503);
  const diff = stats ? {
    inserted: stats.inserted,
    updated: stats.updated,
    unchanged: stats.unchanged,
    deleted: stats.deleted,
  } : undefined;
  return { ...saved, source: fresh.source, diff };
}

export async function collectCachedRepairs(
  token: string, filters: Filters, emit: (event: Progress) => void, signal: AbortSignal,
  options: { client?: FestoClient; store?: IncidentStore } = {},
) {
  const client = options.client ?? new FestoClient(token, { signal });
  try {
    emit({ type: 'progress', message: 'Loading machines…', scanned: 0, matched: 0 });
    // Validate token and current machine access on EVERY request, even cache hits.
    const machines = await client.machines();
    signal.throwIfAborted();
    const account = accountKeyForVerifiedToken(token);
    const store = options.store ?? getIncidentStore();
    const loader = new MachineLoader();
    const report = (message: string) => emit({ type: 'progress', message, scanned: 0, matched: 0 });
    return await collectRepairs(client, filters, emit, signal, { machines,
      read: (machine) => readThroughMachine(store, account, client, loader, machine, false, report, signal),
    });
  } catch (error) { client.cancel(); throw error; }
}

export interface MachineSyncPlan {
  pending: Machine[];
  skipped: Array<{ machine: Machine; syncedAt: string; incidentCount: number }>;
}

export function planMachineSyncOrder(
  machines: Machine[],
  syncMeta: ReadonlyMap<string, MachineSyncMeta>,
  options: { skipSyncedSince?: string | null; order?: 'stalest' | 'default' } = {},
): MachineSyncPlan {
  const cutoffMs = options.skipSyncedSince ? Date.parse(options.skipSyncedSince) : Number.NaN;
  const hasCutoff = Number.isFinite(cutoffMs);
  const skipped: MachineSyncPlan['skipped'] = [];
  const pendingWithMeta: Array<{ machine: Machine; index: number; syncedAtMs: number }> = [];

  machines.forEach((machine, index) => {
    const meta = syncMeta.get(machine.id);
    const syncedAtMs = meta ? Date.parse(meta.syncedAt) : Number.NaN;
    if (hasCutoff && meta && Number.isFinite(syncedAtMs) && syncedAtMs >= cutoffMs) {
      skipped.push({ machine, syncedAt: meta.syncedAt, incidentCount: meta.incidentCount });
      return;
    }
    pendingWithMeta.push({ machine, index, syncedAtMs });
  });

  if (options.order !== 'default' && syncMeta.size > 0) {
    pendingWithMeta.sort((a, b) => {
      const aSynced = Number.isFinite(a.syncedAtMs);
      const bSynced = Number.isFinite(b.syncedAtMs);
      if (aSynced !== bSynced) return aSynced ? 1 : -1; // Never-synced machines first
      if (aSynced && bSynced && a.syncedAtMs !== b.syncedAtMs) return a.syncedAtMs - b.syncedAtMs; // Oldest first
      return a.index - b.index;
    });
  }

  return {
    pending: pendingWithMeta.map((item) => item.machine),
    skipped,
  };
}

export interface SyncDatabaseOptions {
  client?: FestoClient;
  store?: IncidentStore;
  expiresIn?: number | null;
  refreshToken?: (signal: AbortSignal) => Promise<{ token: string; expiresIn: number | null }>;
  createClient?: (token: string, signal: AbortSignal) => FestoClient;
  triggerSource?: 'manual' | 'scheduled';
  recordRun?: boolean;
  runId?: string;
  mode?: 'full' | 'resume';
  resumeSince?: string | null;
  maxResumeAgeMs?: number | null;
  skipSyncedWithinMinutes?: number | null;
  order?: 'stalest' | 'default';
  onProgressSnapshot?: (snapshot: SyncRunProgressUpdate) => void;
}

export async function syncDatabase(
  token: string, emit: (event: Progress) => void, signal: AbortSignal,
  options: SyncDatabaseOptions = {},
): Promise<SyncResult> {
  const makeClient = options.createClient ?? ((nextToken: string, abort: AbortSignal) => new FestoClient(nextToken, { signal: abort }));
  let activeClient = options.client ?? makeClient(token, signal);
  let syncedMachines = 0, skippedMachines = 0, incidents = 0, totalMachines = 0;
  let lastMachineId: string | null = null;
  let lastMachineName: string | null = null;
  let lastSyncedAt: string | null = null;
  let effectiveCutoff: string | null = null;
  let ownedRunId: string | null = null;
  let activeRunId: string | null = options.runId ?? null;
  let account: string | null = null;
  let storeRef: IncidentStore | null = null;
  const diff: SyncDiffStats = { inserted: 0, updated: 0, unchanged: 0, deleted: 0 };
  const report = (message: string) => emit({ type: 'progress', message, scanned: incidents, matched: syncedMachines + skippedMachines });
  const attachRateLimit = (client: FestoClient) => {
    client.onRateLimit = (seconds) => report(`Festo rate limit reached. Waiting at least ${seconds} seconds, then resuming automatically. You can cancel this query.`);
  };
  attachRateLimit(activeClient);
  const computeRenewAt = (expiresIn?: number | null) =>
    typeof expiresIn === 'number' && expiresIn > 0
      ? Date.now() + Math.max(30_000, (expiresIn - 300) * 1000)
      : Number.POSITIVE_INFINITY;
  let renewAt = computeRenewAt(options.expiresIn);

  const buildSnapshot = (): SyncRunProgressUpdate => ({
    accountKey: account,
    machinesTotal: totalMachines,
    machinesSynced: syncedMachines,
    machinesSkipped: skippedMachines,
    incidentsTotal: incidents,
    diff: { ...diff },
    lastMachineId,
    lastMachineName,
    lastSyncedAt,
    checkpointSince: effectiveCutoff,
  });

  const flushProgress = async () => {
    const snapshot = buildSnapshot();
    options.onProgressSnapshot?.(snapshot);
    if (activeRunId && storeRef?.updateSyncRunProgress) {
      await storeRef.updateSyncRunProgress(activeRunId, snapshot).catch(() => {});
    }
  };

  try {
    report('Loading machines…');
    const machines = await activeClient.machines();
    signal.throwIfAborted();
    totalMachines = machines.length;
    account = accountKeyForVerifiedToken(token);
    const store = options.store ?? getIncidentStore();
    storeRef = store;
    const loader = new MachineLoader();

    if (options.mode === 'resume') {
      if (options.resumeSince && Number.isFinite(Date.parse(options.resumeSince))) {
        effectiveCutoff = options.resumeSince;
      } else if (store.latestIncompleteRun) {
        const incomplete = await store.latestIncompleteRun(account, activeRunId);
        if (incomplete) {
          const candidate = incomplete.checkpointSince ?? incomplete.startedAt;
          const candidateMs = Date.parse(candidate);
          const withinAge =
            !options.maxResumeAgeMs ||
            (Number.isFinite(candidateMs) && Date.now() - candidateMs <= options.maxResumeAgeMs);
          if (withinAge && Number.isFinite(candidateMs)) {
            effectiveCutoff = candidate;
          }
        }
      }
    }

    if (typeof options.skipSyncedWithinMinutes === 'number' && options.skipSyncedWithinMinutes > 0) {
      const freshCutoff = new Date(Date.now() - options.skipSyncedWithinMinutes * 60_000).toISOString();
      if (!effectiveCutoff || Date.parse(freshCutoff) < Date.parse(effectiveCutoff)) {
        effectiveCutoff = freshCutoff;
      }
    }

    const syncMeta = (await store.machineSyncMeta?.(account)) ?? new Map<string, MachineSyncMeta>();
    const plan = planMachineSyncOrder(machines, syncMeta, {
      skipSyncedSince: effectiveCutoff,
      order: options.order ?? 'stalest',
    });
    skippedMachines = plan.skipped.length;
    incidents = plan.skipped.reduce((sum, item) => sum + item.incidentCount, 0);

    if (!activeRunId && options.recordRun !== false && store.startSyncRun) {
      ownedRunId = await store.startSyncRun(options.triggerSource ?? 'manual', account, effectiveCutoff);
      activeRunId = ownedRunId;
    }

    await flushProgress();

    if (skippedMachines > 0) {
      if (plan.pending.length === 0) {
        report(`All ${machines.length} machines are already up to date.`);
      } else {
        report(`Skipped ${skippedMachines} already-synced machines; syncing ${plan.pending.length} remaining machines…`);
      }
    }

    const renewSession = async () => {
      if (!options.refreshToken) return false;
      report('Refreshing Smartenance session…');
      const next = await options.refreshToken(signal);
      if (accountKeyForVerifiedToken(next.token) !== account) {
        throw new FestoError('Refreshed token belongs to a different Smartenance account. Sync stopped.', 401);
      }
      activeClient.cancel();
      activeClient = makeClient(next.token, signal);
      attachRateLimit(activeClient);
      renewAt = computeRenewAt(next.expiresIn);
      return true;
    };

    // A complete machine is committed independently. Cancellation/failure keeps
    // earlier completed machines, while the failed machine keeps its old snapshot.
    for (const machine of plan.pending) {
      if (options.refreshToken && Date.now() >= renewAt) {
        await renewSession();
      }
      let saved: MachineIncidents & { diff?: SyncDiffStats };
      try {
        saved = await readThroughMachine(store, account, activeClient, loader, machine, true, report, signal);
      } catch (error) {
        if (error instanceof FestoError && error.status === 401 && options.refreshToken) {
          await renewSession();
          saved = await readThroughMachine(store, account, activeClient, loader, machine, true, report, signal);
        } else {
          throw error;
        }
      }
      incidents += saved.incidents.length;
      syncedMachines++;
      lastMachineId = machine.id;
      lastMachineName = machine.name || machine.number || machine.id;
      lastSyncedAt = saved.syncedAt;
      if (saved.diff) {
        diff.inserted += saved.diff.inserted;
        diff.updated += saved.diff.updated;
        diff.unchanged += saved.diff.unchanged;
        diff.deleted += saved.diff.deleted;
      }
      await flushProgress();
      if (skippedMachines > 0) {
        report(`Synced ${syncedMachines} of ${plan.pending.length} remaining machines (${skippedMachines} skipped) · ${incidents} incidents.`);
      } else {
        report(`Synced ${syncedMachines} of ${machines.length} machines · ${incidents} incidents.`);
      }
    }
    signal.throwIfAborted();
    const finishedAt = new Date().toISOString();
    if (ownedRunId && store.finishSyncRun) {
      await store.finishSyncRun(ownedRunId, {
        ...buildSnapshot(),
        lastSyncedAt: lastSyncedAt ?? finishedAt,
        status: 'succeeded',
      });
    }
    return {
      machines,
      syncedMachines,
      skippedMachines,
      totalMachines: machines.length,
      incidents,
      syncedAt: finishedAt,
      diff,
      runId: activeRunId ?? undefined,
      checkpointSince: effectiveCutoff,
      lastMachineId,
      lastMachineName,
    };
  } catch (error) {
    activeClient.cancel();
    if (ownedRunId && storeRef?.finishSyncRun) {
      await storeRef.finishSyncRun(ownedRunId, {
        ...buildSnapshot(),
        status: 'failed',
        errorMessage: errorMessage(error),
      }).catch(() => {});
    }
    throw error;
  }
}
