import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { FestoError } from "./client.ts";
import type { Incident, Machine, MachineSyncSummary, SyncDiffStats, SyncRunSummary } from "./types.ts";

export interface IncidentSnapshot { incidents: Incident[]; syncedAt: string }
export interface ReplaceResult extends SyncDiffStats { applied: boolean }
export interface MachineSyncMeta { syncedAt: string; incidentCount: number }
export interface SyncRunProgressUpdate {
  accountKey?: string | null;
  machinesTotal?: number;
  machinesSynced?: number;
  machinesSkipped?: number;
  incidentsTotal?: number;
  diff?: SyncDiffStats;
  lastMachineId?: string | null;
  lastMachineName?: string | null;
  lastSyncedAt?: string | null;
  checkpointSince?: string | null;
}
export interface SyncRunOutcome extends SyncRunProgressUpdate {
  status: "succeeded" | "failed";
  errorMessage?: string | null;
}
export interface IncidentStore {
  read(account: string, machineId: string): Promise<IncidentSnapshot | null>;
  revision(): Promise<string>;
  replace(
    account: string,
    machine: Machine,
    incidents: Incident[],
    revision: string,
    signal?: AbortSignal,
  ): Promise<ReplaceResult | void>;
  machineSyncMeta?(account: string): Promise<Map<string, MachineSyncMeta>>;
  startSyncRun?(
    triggerSource: "scheduled" | "manual",
    accountKey?: string | null,
    checkpointSince?: string | null,
  ): Promise<string>;
  updateSyncRunProgress?(id: string, progress: SyncRunProgressUpdate): Promise<void>;
  finishSyncRun?(id: string, outcome: SyncRunOutcome): Promise<void>;
  latestSyncRun?(accountKey?: string | null): Promise<SyncRunSummary | null>;
  latestIncompleteRun?(accountKey: string, excludeRunId?: string | null): Promise<SyncRunSummary | null>;
  machineSyncSummary?(accountKey?: string | null): Promise<MachineSyncSummary>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function incidentRowHash(incident: Incident): string {
  return createHash("sha256").update(canonicalJson(incident)).digest("hex");
}

// Only call after the same token has successfully authenticated with Festo.
// Upstream authentication, not merely decoding a JWT, establishes the identity.
export function accountKeyForVerifiedToken(token: string): string {
  let identity = `token:${token}`;
  try {
    const parts = token.split('.');
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (parts.length === 3 && typeof claims.iss === 'string' && claims.iss &&
        typeof claims.sub === 'string' && claims.sub) {
      identity = JSON.stringify([claims.iss, claims.sub, claims.aud ?? null, claims.tid ?? null]);
    }
  } catch { /* Opaque tokens use isolated hashes and cannot share accounts. */ }
  return createHash('sha256').update(identity).digest('hex');
}

function databaseError() {
  return new FestoError("PostgreSQL is unavailable. Check DATABASE_URL and the database service, then try again.", 503);
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value;
  return null;
}

function toSyncRunSummary(row: Record<string, unknown>): SyncRunSummary {
  const startedAt = toIsoTimestamp(row.started_at) ?? new Date(0).toISOString();
  return {
    id: String(row.id),
    triggerSource: row.trigger_source as "scheduled" | "manual",
    status: row.status as "running" | "succeeded" | "failed",
    machinesTotal: Number(row.machines_total ?? 0),
    machinesSynced: Number(row.machines_synced ?? 0),
    machinesSkipped: Number(row.machines_skipped ?? 0),
    incidentsTotal: Number(row.incidents_total ?? 0),
    diff: {
      inserted: Number(row.incidents_inserted ?? 0),
      updated: Number(row.incidents_updated ?? 0),
      unchanged: Number(row.incidents_unchanged ?? 0),
      deleted: Number(row.incidents_deleted ?? 0),
    },
    lastMachineId: typeof row.last_machine_id === "string" ? row.last_machine_id : null,
    lastMachineName: typeof row.last_machine_name === "string" ? row.last_machine_name : null,
    lastSyncedAt: toIsoTimestamp(row.last_synced_at),
    checkpointSince: toIsoTimestamp(row.checkpoint_since),
    startedAt,
    updatedAt: toIsoTimestamp(row.updated_at) ?? startedAt,
    finishedAt: toIsoTimestamp(row.finished_at),
    errorMessage: typeof row.error_message === "string" ? row.error_message : null,
  };
}

export class PostgresIncidentStore implements IncidentStore {
  private pool: pg.Pool;
  private ready?: Promise<void>;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 12, connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000, statement_timeout: 30000 });
    // Never log connection strings, credentials or database rows.
    this.pool.on('error', () => {});
  }
  async initialize() {
    this.ready ??= (async () => {
      const sql = await readFile(resolve(process.cwd(), 'backend/db/schema.sql'), 'utf8');
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('smartenance-schema-v1', 0))");
        await client.query(sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    })().catch(() => { this.ready = undefined; throw databaseError(); });
    return this.ready;
  }
  async read(account: string, machineId: string): Promise<IncidentSnapshot | null> {
    await this.initialize();
    try {
      // One statement sees a consistent committed machine snapshot, including
      // an explicitly complete empty machine. Missing rows are a cache miss.
      const result = await this.pool.query(`
        SELECT m.synced_at, m.incident_count,
          COALESCE(jsonb_agg(i.incident ORDER BY i.incident_id)
            FILTER (WHERE i.incident_id IS NOT NULL), '[]'::jsonb) AS incidents
        FROM smartenance_machines m LEFT JOIN smartenance_incidents i
          USING (account_key, machine_id)
        WHERE m.account_key = $1 AND m.machine_id = $2
        GROUP BY m.account_key, m.machine_id`, [account, machineId]);
      const row = result.rows[0];
      if (!row || row.incidents.length !== row.incident_count) return null;
      return { incidents: row.incidents, syncedAt: row.synced_at.toISOString() };
    } catch { throw databaseError(); }
  }
  async revision(): Promise<string> {
    await this.initialize();
    try {
      const result = await this.pool.query("SELECT nextval('smartenance_snapshot_revision') AS revision");
      return String(result.rows[0].revision);
    } catch { throw databaseError(); }
  }
  async replace(
    account: string,
    machine: Machine,
    incidents: Incident[],
    revision: string,
    signal?: AbortSignal,
  ): Promise<ReplaceResult> {
    await this.initialize();
    signal?.throwIfAborted();
    const client = await this.pool.connect().catch(() => { throw databaseError(); });
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${account}:${machine.id}`]);
      signal?.throwIfAborted();
      // Older in-flight queries must not overwrite a newer sync snapshot.
      const updated = await client.query(`
        INSERT INTO smartenance_machines (account_key, machine_id, machine, revision, incident_count)
        VALUES ($1, $2, $3::jsonb, $4, $5)
        ON CONFLICT (account_key, machine_id) DO UPDATE
          SET machine = EXCLUDED.machine, revision = EXCLUDED.revision,
              incident_count = EXCLUDED.incident_count, synced_at = clock_timestamp()
          WHERE smartenance_machines.revision < EXCLUDED.revision
        RETURNING machine_id`, [account, machine.id, JSON.stringify(machine), revision, incidents.length]);
      if (!updated.rowCount) {
        await client.query('COMMIT');
        return { applied: false, inserted: 0, updated: 0, unchanged: 0, deleted: 0 };
      }

      // Incremental row_hash diff: only insert new rows, update modified rows,
      // and delete rows that no longer exist upstream.
      const existingResult = await client.query<{ incident_id: string; row_hash: string }>(
        'SELECT incident_id, row_hash FROM smartenance_incidents WHERE account_key = $1 AND machine_id = $2',
        [account, machine.id],
      );
      const existing = new Map(existingResult.rows.map((r) => [r.incident_id, r.row_hash]));
      const seen = new Set<string>();
      let inserted = 0;
      let updatedCount = 0;
      let unchanged = 0;
      const toInsert: { id: string; incident: Incident; hash: string }[] = [];
      const toUpdate: { id: string; incident: Incident; hash: string }[] = [];

      for (const incident of incidents) {
        const hash = incidentRowHash(incident);
        if (seen.has(incident.id)) {
          // Force a genuine PostgreSQL primary-key violation and full transaction rollback.
          toInsert.push({ id: incident.id, incident, hash });
          continue;
        }
        seen.add(incident.id);
        const prevHash = existing.get(incident.id);
        if (prevHash === undefined) {
          inserted++;
          toInsert.push({ id: incident.id, incident, hash });
        } else if (prevHash !== hash) {
          updatedCount++;
          toUpdate.push({ id: incident.id, incident, hash });
        } else {
          unchanged++;
        }
      }

      const removedIds: string[] = [];
      for (const existingId of existing.keys()) {
        if (!seen.has(existingId)) removedIds.push(existingId);
      }

      if (removedIds.length > 0) {
        signal?.throwIfAborted();
        await client.query(
          'DELETE FROM smartenance_incidents WHERE account_key = $1 AND machine_id = $2 AND incident_id = ANY($3::uuid[])',
          [account, machine.id, removedIds],
        );
      }

      for (let offset = 0; offset < toInsert.length; offset += 500) {
        signal?.throwIfAborted();
        await client.query(`
          INSERT INTO smartenance_incidents (account_key, machine_id, incident_id, incident, row_hash, updated_at)
          SELECT $1, $2, (item->>'id')::uuid, item->'incident', item->>'hash', clock_timestamp()
          FROM jsonb_array_elements($3::jsonb) AS item`,
        [account, machine.id, JSON.stringify(toInsert.slice(offset, offset + 500))]);
      }

      for (let offset = 0; offset < toUpdate.length; offset += 500) {
        signal?.throwIfAborted();
        await client.query(`
          INSERT INTO smartenance_incidents (account_key, machine_id, incident_id, incident, row_hash, updated_at)
          SELECT $1, $2, (item->>'id')::uuid, item->'incident', item->>'hash', clock_timestamp()
          FROM jsonb_array_elements($3::jsonb) AS item
          ON CONFLICT (account_key, machine_id, incident_id) DO UPDATE
            SET incident = EXCLUDED.incident,
                row_hash = EXCLUDED.row_hash,
                updated_at = clock_timestamp()`,
        [account, machine.id, JSON.stringify(toUpdate.slice(offset, offset + 500))]);
      }

      signal?.throwIfAborted();
      await client.query('COMMIT');
      return { applied: true, inserted, updated: updatedCount, unchanged, deleted: removedIds.length };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (signal?.aborted) throw signal.reason;
      if (error instanceof FestoError) throw error;
      throw databaseError();
    } finally { client.release(); }
  }
  async withAutoSyncLock<T>(
    run: () => Promise<T>,
  ): Promise<{ acquired: false } | { acquired: true; value: T }> {
    await this.initialize();
    const client = await this.pool.connect().catch(() => { throw databaseError(); });
    let locked = false;
    try {
      const res = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('smartenance-auto-sync-v1', 0)) AS locked",
      );
      locked = Boolean(res.rows[0]?.locked);
      if (!locked) return { acquired: false };
      const value = await run();
      return { acquired: true, value };
    } finally {
      if (locked) {
        await client
          .query("SELECT pg_advisory_unlock(hashtextextended('smartenance-auto-sync-v1', 0))")
          .catch(() => {});
      }
      client.release();
    }
  }
  async machineSyncMeta(account: string): Promise<Map<string, MachineSyncMeta>> {
    await this.initialize();
    try {
      // Only complete committed snapshots can be treated as synced checkpoints.
      const result = await this.pool.query<{
        machine_id: string;
        synced_at: Date;
        incident_count: number;
      }>(
        `SELECT m.machine_id, m.synced_at, m.incident_count
         FROM smartenance_machines m
         LEFT JOIN smartenance_incidents i
           USING (account_key, machine_id)
         WHERE m.account_key = $1
         GROUP BY m.account_key, m.machine_id, m.synced_at, m.incident_count
         HAVING COUNT(i.incident_id) = m.incident_count`,
        [account],
      );
      return new Map(
        result.rows.map((row) => [
          row.machine_id,
          { syncedAt: row.synced_at.toISOString(), incidentCount: Number(row.incident_count ?? 0) },
        ]),
      );
    } catch { throw databaseError(); }
  }
  async machineSyncSummary(accountKey: string | null = null): Promise<MachineSyncSummary> {
    await this.initialize();
    try {
      const result = await this.pool.query<{
        synced_machines: number;
        oldest_synced_at: Date | null;
        newest_synced_at: Date | null;
      }>(
        `SELECT COUNT(*)::int AS synced_machines,
                MIN(synced_at) AS oldest_synced_at,
                MAX(synced_at) AS newest_synced_at
         FROM smartenance_machines
         WHERE ($1::text IS NULL OR account_key = $1)`,
        [accountKey],
      );
      const row = result.rows[0];
      return {
        syncedMachines: Number(row?.synced_machines ?? 0),
        oldestSyncedAt: toIsoTimestamp(row?.oldest_synced_at),
        newestSyncedAt: toIsoTimestamp(row?.newest_synced_at),
      };
    } catch { throw databaseError(); }
  }
  async startSyncRun(
    triggerSource: "scheduled" | "manual",
    accountKey: string | null = null,
    checkpointSince: string | null = null,
  ): Promise<string> {
    await this.initialize();
    try {
      const result = await this.pool.query<{ id: string }>(
        `INSERT INTO smartenance_sync_runs (trigger_source, account_key, status, checkpoint_since)
         VALUES ($1, $2, 'running', $3::timestamptz)
         RETURNING id`,
        [triggerSource, accountKey, checkpointSince],
      );
      return String(result.rows[0].id);
    } catch { throw databaseError(); }
  }
  async updateSyncRunProgress(
    id: string,
    progress: SyncRunProgressUpdate,
  ): Promise<void> {
    await this.initialize();
    try {
      await this.pool.query(
        `UPDATE smartenance_sync_runs
         SET account_key = COALESCE($2, account_key),
             machines_total = COALESCE($3, machines_total),
             machines_synced = COALESCE($4, machines_synced),
             machines_skipped = COALESCE($5, machines_skipped),
             incidents_total = COALESCE($6, incidents_total),
             incidents_inserted = COALESCE($7, incidents_inserted),
             incidents_updated = COALESCE($8, incidents_updated),
             incidents_unchanged = COALESCE($9, incidents_unchanged),
             incidents_deleted = COALESCE($10, incidents_deleted),
             last_machine_id = COALESCE($11::uuid, last_machine_id),
             last_machine_name = COALESCE($12, last_machine_name),
             last_synced_at = COALESCE($13::timestamptz, last_synced_at),
             checkpoint_since = COALESCE($14::timestamptz, checkpoint_since),
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [
          id,
          progress.accountKey ?? null,
          progress.machinesTotal ?? null,
          progress.machinesSynced ?? null,
          progress.machinesSkipped ?? null,
          progress.incidentsTotal ?? null,
          progress.diff?.inserted ?? null,
          progress.diff?.updated ?? null,
          progress.diff?.unchanged ?? null,
          progress.diff?.deleted ?? null,
          progress.lastMachineId ?? null,
          progress.lastMachineName ?? null,
          progress.lastSyncedAt ?? null,
          progress.checkpointSince ?? null,
        ],
      );
    } catch { throw databaseError(); }
  }
  async finishSyncRun(
    id: string,
    outcome: SyncRunOutcome,
  ): Promise<void> {
    await this.initialize();
    try {
      await this.pool.query(
        `UPDATE smartenance_sync_runs
         SET status = $2,
             account_key = COALESCE($3, account_key),
             machines_total = COALESCE($4, machines_total),
             machines_synced = COALESCE($5, machines_synced),
             machines_skipped = COALESCE($6, machines_skipped),
             incidents_total = COALESCE($7, incidents_total),
             incidents_inserted = COALESCE($8, incidents_inserted),
             incidents_updated = COALESCE($9, incidents_updated),
             incidents_unchanged = COALESCE($10, incidents_unchanged),
             incidents_deleted = COALESCE($11, incidents_deleted),
             last_machine_id = COALESCE($12::uuid, last_machine_id),
             last_machine_name = COALESCE($13, last_machine_name),
             last_synced_at = COALESCE($14::timestamptz, last_synced_at),
             checkpoint_since = COALESCE($15::timestamptz, checkpoint_since),
             updated_at = clock_timestamp(),
             finished_at = clock_timestamp(),
             error_message = $16
         WHERE id = $1`,
        [
          id,
          outcome.status,
          outcome.accountKey ?? null,
          outcome.machinesTotal ?? null,
          outcome.machinesSynced ?? null,
          outcome.machinesSkipped ?? null,
          outcome.incidentsTotal ?? null,
          outcome.diff?.inserted ?? null,
          outcome.diff?.updated ?? null,
          outcome.diff?.unchanged ?? null,
          outcome.diff?.deleted ?? null,
          outcome.lastMachineId ?? null,
          outcome.lastMachineName ?? null,
          outcome.lastSyncedAt ?? null,
          outcome.checkpointSince ?? null,
          outcome.errorMessage ?? null,
        ],
      );
    } catch { throw databaseError(); }
  }
  async latestSyncRun(accountKey: string | null = null): Promise<SyncRunSummary | null> {
    await this.initialize();
    try {
      const result = await this.pool.query(
        `SELECT *
         FROM smartenance_sync_runs
         WHERE ($1::text IS NULL OR account_key = $1)
         ORDER BY started_at DESC, id DESC
         LIMIT 1`,
        [accountKey],
      );
      return result.rows[0] ? toSyncRunSummary(result.rows[0]) : null;
    } catch { throw databaseError(); }
  }
  async latestIncompleteRun(
    accountKey: string,
    excludeRunId: string | null = null,
  ): Promise<SyncRunSummary | null> {
    await this.initialize();
    try {
      const result = await this.pool.query(
        `SELECT *
         FROM smartenance_sync_runs
         WHERE account_key = $1
           AND ($2::bigint IS NULL OR id <> $2)
         ORDER BY started_at DESC, id DESC
         LIMIT 1`,
        [accountKey, excludeRunId],
      );
      const row = result.rows[0];
      if (!row || row.status === "succeeded") return null;
      const summary = toSyncRunSummary(row);
      const completed = summary.machinesSynced + summary.machinesSkipped;
      if (completed <= 0 && !summary.checkpointSince) return null;
      if (summary.machinesTotal > 0 && completed >= summary.machinesTotal) return null;
      return summary;
    } catch { throw databaseError(); }
  }
  async latestScheduledRun(): Promise<SyncRunSummary | null> {
    await this.initialize();
    try {
      const result = await this.pool.query(
        `SELECT *
         FROM smartenance_sync_runs
         WHERE trigger_source = 'scheduled'
         ORDER BY started_at DESC, id DESC
         LIMIT 1`,
      );
      return result.rows[0] ? toSyncRunSummary(result.rows[0]) : null;
    } catch { throw databaseError(); }
  }
  async lastSucceededScheduledAt(): Promise<string | null> {
    await this.initialize();
    try {
      const result = await this.pool.query<{ finished_at: Date }>(
        `SELECT finished_at
         FROM smartenance_sync_runs
         WHERE trigger_source = 'scheduled' AND status = 'succeeded' AND finished_at IS NOT NULL
         ORDER BY finished_at DESC, id DESC
         LIMIT 1`,
      );
      return result.rows[0]?.finished_at ? result.rows[0].finished_at.toISOString() : null;
    } catch { throw databaseError(); }
  }
  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>> {
    await this.initialize();
    try {
      return await this.pool.query<R>(text, values);
    } catch {
      throw databaseError();
    }
  }
  async withReadOnlySnapshot<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    await this.initialize();
    const client = await this.pool.connect().catch(() => {
      throw databaseError();
    });
    try {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const value = await run(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async close() { await this.pool.end(); }
}

// Reuse the pool across requests, but replace stale instances if Vite HMR reloads this class.
const shared = globalThis as typeof globalThis & { festoPostgres?: PostgresIncidentStore };
export function getIncidentStore(): PostgresIncidentStore {
  if (!process.env.DATABASE_URL)
    throw new FestoError("Configure DATABASE_URL to enable the PostgreSQL database.", 503);
  const existing = shared.festoPostgres;
  if (
    existing &&
    existing instanceof PostgresIncidentStore &&
    typeof existing.query === "function" &&
    typeof existing.withReadOnlySnapshot === "function" &&
    typeof existing.machineSyncMeta === "function" &&
    typeof existing.updateSyncRunProgress === "function"
  ) {
    return existing;
  }
  void existing?.close().catch(() => {});
  const fresh = new PostgresIncidentStore(process.env.DATABASE_URL);
  shared.festoPostgres = fresh;
  return fresh;
}
