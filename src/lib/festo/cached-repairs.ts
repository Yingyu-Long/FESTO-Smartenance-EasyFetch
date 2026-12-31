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

function isBulkFallbackError(error: unknown): boolean {
  if (error instanceof BulkExportUnsupported) return true;
  if (!(error instanceof FestoError)) return false;
  if (error.status === 403 || error.status === 404) return true;
  return [400, 405, 500, 501, 502, 503, 504].includes(error.upstreamStatus ?? 0);
}

// Reads a complete, unfiltered machine snapshot. Never persist only the rows
// matching the user's dates or status: later queries may need other records.
export class MachineLoader {
  private bulkAvailable = true;
  private bulkStrategy: 'untested' | 'export_incidents' | 'export_machine_logs' | 'standard' = 'untested';
  private probePromise: Promise<Omit<MachineIncidents, 'syncedAt'> | null> | null = null;
  private probedMachineId: string | null = null;

  private async loadViaStandard(
    client: FestoClient,
    machine: Machine,
    report: (message: string) => void,
  ): Promise<Omit<MachineIncidents, 'syncedAt'>> {
    const incidents: Incident[] = [];
    for await (const page of client.pages<Incident>('/incidents', { machineId: machine.id }, 1000)) {
      for (let offset = 0; offset < page.length; offset += 6) {
        const batch = await Promise.all(page.slice(offset, offset + 6).map(async (log) => {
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

  async load(client: FestoClient, machine: Machine, report: (message: string) => void): Promise<Omit<MachineIncidents, 'syncedAt'>> {
    client.throwIfAborted();
    const hasCustomBulk = client.bulkIncidents !== FestoClient.prototype.bulkIncidents;
    if (hasCustomBulk) {
      if (this.bulkAvailable) {
        try {
          const incidents = await client.bulkIncidents(machine.id);
          validateSnapshot(incidents, machine.id);
          return { incidents, source: 'bulk' };
        } catch (error) {
          client.throwIfAborted();
          if (!isBulkFallbackError(error)) throw error;
          if (error instanceof FestoError) this.bulkAvailable = false;
          const serverFailure = error instanceof FestoError && [500, 502, 503, 504].includes(error.upstreamStatus ?? 0);
          report(serverFailure ? `Bulk export failed (${error.upstreamStatus}). Using the standard query.`
            : 'Bulk export unavailable for this machine. Using the standard query.');
        }
      }
      return this.loadViaStandard(client, machine, report);
    }

    if (this.bulkStrategy === 'untested') {
      if (!this.probePromise) {
        this.probedMachineId = machine.id;
        this.probePromise = (async () => {
          let firstError: unknown;
          try {
            const incidents = await client.bulkIncidents(machine.id);
            validateSnapshot(incidents, machine.id);
            this.bulkStrategy = 'export_incidents';
            return { incidents, source: 'bulk' as const };
          } catch (error) {
            client.throwIfAborted();
            if (!isBulkFallbackError(error)) throw error;
            firstError = error;
          }
          try {
            const incidents = await client.bulkMachineLogs(machine.id);
            validateSnapshot(incidents, machine.id);
            this.bulkStrategy = 'export_machine_logs';
            return { incidents, source: 'bulk' as const };
          } catch (error) {
            client.throwIfAborted();
            if (!isBulkFallbackError(error)) throw error;
            this.bulkStrategy = 'standard';
            const reportError = firstError instanceof FestoError && [500, 502, 503, 504].includes(firstError.upstreamStatus ?? 0)
              ? firstError
              : error;
            const serverFailure = reportError instanceof FestoError && [500, 502, 503, 504].includes(reportError.upstreamStatus ?? 0);
            report(serverFailure ? `Bulk export failed (${reportError.upstreamStatus}). Using the standard query.`
              : 'Bulk export unavailable for this machine. Using the standard query.');
            return null;
          }
        })().catch((error) => {
          this.probePromise = null;
          this.probedMachineId = null;
          throw error;
        });
      }
      const isProber = this.probedMachineId === machine.id;
      const probed = await this.probePromise;
      if (isProber && probed) return probed;
    }

    if (this.bulkStrategy === 'export_incidents') {
      try {
        const incidents = await client.bulkIncidents(machine.id);
        validateSnapshot(incidents, machine.id);
        return { incidents, source: 'bulk' };
      } catch (error) {
        client.throwIfAborted();
        if (!isBulkFallbackError(error)) throw error;
        this.bulkStrategy = 'standard';
        const serverFailure = error instanceof FestoError && [500, 502, 503, 504].includes(error.upstreamStatus ?? 0);
        report(serverFailure ? `Bulk export failed (${error.upstreamStatus}). Using the standard query.`
          : 'Bulk export unavailable for this machine. Using the standard query.');
      }
    } else if (this.bulkStrategy === 'export_machine_logs') {
      try {
        const incidents = await client.bulkMachineLogs(machine.id);
        validateSnapshot(incidents, machine.id);
        return { incidents, source: 'bulk' };
      } catch (error) {
        client.throwIfAborted();
        if (!isBulkFallbackError(error)) throw error;
        this.bulkStrategy = 'standard';
        const serverFailure = error instanceof FestoError && [500, 502, 503, 504].includes(error.upstreamStatus ?? 0);
        report(serverFailure ? `Bulk export failed (${error.upstreamStatus}). Using the standard query.`
          : 'Bulk export unavailable for this machine. Using the standard query.');
      }
    }

    return this.loadViaStandard(client, machine, report);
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
  const diff = stats ? {
    inserted: stats.inserted,
    updated: stats.updated,
    unchanged: stats.unchanged,
    deleted: stats.deleted,
  } : undefined;
  // Reuse the freshly validated in-memory snapshot when our write won; only
  // re-read from PostgreSQL in the rare case a newer concurrent revision won.
  if (stats && stats.applied === false) {
    const saved = await store.read(account, machine.id);
    if (!saved) throw new FestoError('The database snapshot is incomplete. Please sync again.', 503);
    return { ...saved, source: fresh.source, diff };
  }
  return { incidents: fresh.incidents, syncedAt: new Date().toISOString(), source: fresh.source, diff };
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

export const DEFAULT_SYNC_CONCURRENCY = 5;
export const MAX_SYNC_CONCURRENCY = 10;
const EXPORT_BATCH_SIZE = 25;

export function resolveSyncConcurrency(explicit?: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = explicit ?? (env.SYNC_CONCURRENCY !== undefined && env.SYNC_CONCURRENCY !== ''
    ? Number(env.SYNC_CONCURRENCY)
    : Number.NaN);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.min(MAX_SYNC_CONCURRENCY, Math.max(1, Math.floor(raw)));
  }
  return DEFAULT_SYNC_CONCURRENCY;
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
  concurrency?: number;
  onProgressSnapshot?: (snapshot: SyncRunProgressUpdate) => void;
}

export async function syncDatabase(
  token: string, emit: (event: Progress) => void, signal: AbortSignal,
  options: SyncDatabaseOptions = {},
): Promise<SyncResult> {
  const concurrency = resolveSyncConcurrency(options.concurrency);
  const makeClient = options.createClient ?? ((nextToken: string, abort: AbortSignal) => new FestoClient(nextToken, { signal: abort }));
  let activeClient = options.client ?? makeClient(token, signal);
  const trackedClients = new Set<FestoClient>([activeClient]);
  let clientEpoch = 0;
  let renewInFlight: Promise<boolean> | null = null;
  const cancelAllClients = () => {
    for (const c of trackedClients) c.cancel();
  };
  const onAbort = () => cancelAllClients();
  if (signal.aborted) cancelAllClients();
  else signal.addEventListener('abort', onAbort, { once: true });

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

  // Serialize progress persistence so concurrent machine completions never
  // overwrite newer counts with older snapshots.
  let progressChain: Promise<void> = Promise.resolve();
  const flushProgress = (): Promise<void> => {
    const next = progressChain.then(async () => {
      const snapshot = buildSnapshot();
      options.onProgressSnapshot?.(snapshot);
      if (activeRunId && storeRef?.updateSyncRunProgress) {
        await storeRef.updateSyncRunProgress(activeRunId, snapshot).catch(() => {});
      }
    });
    progressChain = next.catch(() => {});
    return next;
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

    // Single-flight token refresh shared by all concurrent workers. Keeps prior
    // clients alive for already in-flight Blob downloads until sync ends/aborts.
    const renewSession = async (expectedEpoch: number): Promise<boolean> => {
      if (!options.refreshToken) return false;
      if (clientEpoch > expectedEpoch) return true;
      if (renewInFlight) return renewInFlight;
      renewInFlight = (async () => {
        try {
          if (clientEpoch > expectedEpoch) return true;
          report('Refreshing Smartenance session…');
          const next = await options.refreshToken!(signal);
          if (accountKeyForVerifiedToken(next.token) !== account) {
            throw new FestoError('Refreshed token belongs to a different Smartenance account. Sync stopped.', 401);
          }
          const nextClient = makeClient(next.token, signal);
          trackedClients.add(nextClient);
          attachRateLimit(nextClient);
          activeClient = nextClient;
          clientEpoch++;
          renewAt = computeRenewAt(next.expiresIn);
          return true;
        } finally {
          renewInFlight = null;
        }
      })();
      return renewInFlight;
    };

    const commitMachineSnapshot = async (
      machine: Machine,
      machineIncidents: Incident[],
      source: 'bulk' | 'standard',
      revision: string,
    ) => {
      signal.throwIfAborted();
      validateSnapshot(machineIncidents, machine.id);
      const stats = await store.replace(account!, machine, machineIncidents, revision, signal);
      const diffPart = stats
        ? { inserted: stats.inserted, updated: stats.updated, unchanged: stats.unchanged, deleted: stats.deleted }
        : undefined;
      let saved: MachineIncidents & { diff?: SyncDiffStats };
      if (stats && stats.applied === false) {
        const existing = await store.read(account!, machine.id);
        if (!existing) throw new FestoError('The database snapshot is incomplete. Please sync again.', 503);
        saved = { ...existing, source, diff: diffPart };
      } else {
        saved = { incidents: machineIncidents, syncedAt: new Date().toISOString(), source, diff: diffPart };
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
    };

    const reportSyncProgress = () => {
      if (skippedMachines > 0) {
        report(`Synced ${syncedMachines} of ${plan.pending.length} remaining machines (${skippedMachines} skipped) · ${incidents} incidents.`);
      } else {
        report(`Synced ${syncedMachines} of ${machines.length} machines · ${incidents} incidents.`);
      }
    };

    // Tier 1: Try Festo Export 2.0 multi-machine JSON batch export (POST /export/incidents)
    // when running against a real FestoClient. Falls back seamlessly to Tier 2/3 if unsupported.
    let remainingPending = plan.pending;
    const hasCustomBulk = activeClient.bulkIncidents !== FestoClient.prototype.bulkIncidents;
    if (!hasCustomBulk && remainingPending.length >= 2) {
      const completedByBatch = new Set<string>();
      const chunks: Machine[][] = [];
      for (let offset = 0; offset < remainingPending.length; offset += EXPORT_BATCH_SIZE) {
        chunks.push(remainingPending.slice(offset, offset + EXPORT_BATCH_SIZE));
      }
      const runBatchChunk = async (chunk: Machine[]) => {
        if (options.refreshToken && Date.now() >= renewAt) {
          await renewSession(clientEpoch);
        }
        const revision = await store.revision();
        const attemptEpoch = clientEpoch;
        const attemptClient = activeClient;
        const batchIds = chunk.map((m) => m.id);
        let grouped: Map<string, Incident[]>;
        try {
          grouped = await attemptClient.exportIncidentsBatch(batchIds);
        } catch (error) {
          if (error instanceof FestoError && error.status === 401 && options.refreshToken && !signal.aborted) {
            await renewSession(attemptEpoch);
            grouped = await activeClient.exportIncidentsBatch(batchIds);
          } else {
            throw error;
          }
        }
        for (const machine of chunk) {
          await commitMachineSnapshot(machine, grouped.get(machine.id) ?? [], 'bulk', revision);
          completedByBatch.add(machine.id);
        }
        await flushProgress();
        reportSyncProgress();
      };

      let batchUnsupported = false;
      try {
        report(`Running batch bulk export (${chunks[0].length} machines per batch)…`);
        await runBatchChunk(chunks[0]);
      } catch (error) {
        signal.throwIfAborted();
        if (!isBulkFallbackError(error)) throw error;
        batchUnsupported = true;
      }

      if (!batchUnsupported && chunks.length > 1) {
        let chunkIdx = 1;
        let batchError: unknown = null;
        let batchFallback = false;
        const batchWorkers = Math.min(2, chunks.length - 1);
        await Promise.all(
          Array.from({ length: batchWorkers }, async () => {
            while (batchError === null && !batchFallback && !signal.aborted) {
              const i = chunkIdx++;
              if (i >= chunks.length) return;
              try {
                await runBatchChunk(chunks[i]);
              } catch (error) {
                signal.throwIfAborted();
                if (isBulkFallbackError(error)) {
                  batchFallback = true;
                } else if (batchError === null) {
                  batchError = error;
                }
                return;
              }
            }
          }),
        );
        await progressChain;
        if (batchError !== null) throw batchError;
      }

      if (completedByBatch.size > 0) {
        remainingPending = remainingPending.filter((m) => !completedByBatch.has(m.id));
      }
    }

    // Pipeline Festo API lookups, Azure Blob downloads, and PostgreSQL writes
    // across a bounded worker pool. Each machine still commits independently:
    // on failure we stop launching new machines while letting already in-flight
    // healthy machines finish committing (unless explicitly aborted via signal).
    let nextIndex = 0;
    let firstError: unknown = null;
    const workerCount = Math.min(concurrency, remainingPending.length);

    const runWorker = async () => {
      while (firstError === null && !signal.aborted) {
        const idx = nextIndex++;
        if (idx >= remainingPending.length) return;
        const machine = remainingPending[idx];
        try {
          if (options.refreshToken && Date.now() >= renewAt) {
            await renewSession(clientEpoch);
          }
          const attemptEpoch = clientEpoch;
          const attemptClient = activeClient;
          let saved: MachineIncidents & { diff?: SyncDiffStats };
          try {
            saved = await readThroughMachine(store, account!, attemptClient, loader, machine, true, report, signal);
          } catch (error) {
            if (error instanceof FestoError && error.status === 401 && options.refreshToken && !signal.aborted) {
              await renewSession(attemptEpoch);
              saved = await readThroughMachine(store, account!, activeClient, loader, machine, true, report, signal);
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
          reportSyncProgress();
        } catch (error) {
          if (firstError === null) firstError = error;
          return;
        }
      }
    };

    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }
    await progressChain;
    if (firstError !== null) throw firstError;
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
    cancelAllClients();
    await progressChain.catch(() => {});
    if (ownedRunId && storeRef?.finishSyncRun) {
      await storeRef.finishSyncRun(ownedRunId, {
        ...buildSnapshot(),
        status: 'failed',
        errorMessage: errorMessage(error),
      }).catch(() => {});
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
