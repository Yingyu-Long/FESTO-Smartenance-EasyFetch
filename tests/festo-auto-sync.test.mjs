import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  authenticateAutoSync,
  nextScheduledRun,
  parseSyncSchedule,
  previousScheduledRun,
  readAutoSyncStatus,
  runScheduledSyncWithRetries,
  shouldRunCatchUp,
  toResumableSyncRun,
} from '../src/lib/festo/auto-sync.ts';
import { FestoClient, FestoError } from '../src/lib/festo/client.ts';
import {
  MachineLoader,
  planMachineSyncOrder,
  readThroughMachine,
  resolveSyncConcurrency,
  syncDatabase,
} from '../src/lib/festo/cached-repairs.ts';
import { incidentRowHash } from '../src/lib/festo/database.ts';

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const jwt = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

test('incidentRowHash is deterministic across property order and detects nested task edits', () => {
  const a = {
    id: id(1),
    machineId: id(100),
    state: 'Open',
    summary: '压力异常',
    repairTasks: [{ id: id(2), createdAt: '2026-10-01T00:00:00Z', description: '更换密封圈', result: 'Success' }],
  };
  const b = {
    repairTasks: [{ result: 'Success', description: '更换密封圈', createdAt: '2026-10-01T00:00:00Z', id: id(2) }],
    summary: '压力异常',
    state: 'Open',
    machineId: id(100),
    id: id(1),
  };
  assert.equal(incidentRowHash(a), incidentRowHash(b));

  const modified = structuredClone(a);
  modified.repairTasks[0].description = '更换密封圈与阀芯';
  assert.notEqual(incidentRowHash(a), incidentRowHash(modified));
});

test('semi-monthly schedule computes exact 1st and 16th 02:00 UTC+8 slots across month/year boundaries', () => {
  const schedule = parseSyncSchedule({
    FESTO_SYNC_USERNAME: 'api-user',
    FESTO_SYNC_PASSWORD: 'secret',
    SYNC_DAYS_OF_MONTH: '1,16',
    SYNC_TIME_UTC8: '02:00',
  });
  assert.equal(schedule.enabled, true);
  assert.deepEqual(schedule.daysOfMonth, [1, 16]);

  // 2026-11-10 10:00 UTC+8 -> next is 2026-11-16 02:00 UTC+8 (= 2026-11-15T18:00:00.000Z)
  const midMonth = new Date('2026-11-10T02:00:00Z');
  assert.equal(nextScheduledRun(midMonth, schedule).toISOString(), '2026-11-15T18:00:00.000Z');
  assert.equal(previousScheduledRun(midMonth, schedule).toISOString(), '2026-10-31T18:00:00.000Z');

  // 2026-12-20 10:00 UTC+8 -> next rolls over to 2027-01-01 02:00 UTC+8 (= 2026-12-31T18:00:00.000Z)
  const lateDec = new Date('2026-12-20T02:00:00Z');
  assert.equal(nextScheduledRun(lateDec, schedule).toISOString(), '2026-12-31T18:00:00.000Z');
  assert.equal(previousScheduledRun(lateDec, schedule).toISOString(), '2026-12-15T18:00:00.000Z');

  // Catch-up logic: runs when never synced or older than previous slot; skips when up-to-date.
  assert.equal(shouldRunCatchUp(null, lateDec, schedule), true);
  assert.equal(shouldRunCatchUp('2026-12-10T00:00:00Z', lateDec, schedule), true);
  assert.equal(shouldRunCatchUp('2026-12-16T00:00:00Z', lateDec, schedule), false);
  assert.equal(shouldRunCatchUp(null, lateDec, { ...schedule, catchUp: false }), false);

  // Default day of month is 25; web container flag enables status reporting without exposing password.
  const webOnly = parseSyncSchedule({ FESTO_SYNC_CONFIGURED: '1' });
  assert.equal(webOnly.enabled, true);
  assert.deepEqual(webOnly.daysOfMonth, [25]);
  assert.equal(
    nextScheduledRun(new Date('2026-11-24T17:59:00Z'), webOnly).toISOString(),
    '2026-11-24T18:00:00.000Z', // 2026-11-25 02:00 UTC+8
  );
  assert.throws(() => parseSyncSchedule({ SYNC_DAYS_OF_MONTH: '1,31' }), /between 1 and 28/);
  assert.throws(() => parseSyncSchedule({ SYNC_TIME_UTC8: '25:00' }), /HH:MM/);
});

test('authenticateAutoSync auto-selects working Festo ROPC policy on 401', async () => {
  const triedPolicies = [];
  const token = jwt({ iss: 'festo', sub: 'service-user', aud: 'api' });
  const fetcher = async (url) => {
    const policy = new URL(url).searchParams.get('p');
    triedPolicies.push(policy);
    if (policy === 'b2c_1_apisignin_ropc') {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 });
    }
    return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), { status: 200 });
  };
  const auth = await authenticateAutoSync(
    { FESTO_SYNC_USERNAME: 'u@example.com', FESTO_SYNC_PASSWORD: 'pw', FESTO_SYNC_POLICY: 'auto' },
    fetcher,
  );
  assert.equal(auth.token, token);
  assert.equal(auth.expiresIn, 3600);
  assert.deepEqual(triedPolicies, ['b2c_1_apisignin_ropc', 'b2c_1_ropc_apisignin']);
});

test('syncDatabase renews expiring or 401 tokens mid-sync and aggregates diff stats', async () => {
  const m1 = { id: id(1), name: 'M1', number: '1' };
  const m2 = { id: id(2), name: 'M2', number: '2' };
  const initialToken = jwt({ iss: 'festo', sub: 'svc', aud: 'api', exp: 1 });
  const renewedToken = jwt({ iss: 'festo', sub: 'svc', aud: 'api', exp: 2 });
  const tokensUsed = [];

  const data = new Map();
  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read(account, machineId) { return data.get(`${account}:${machineId}`) ?? null; },
    async replace(account, machine, incidents) {
      data.set(`${account}:${machine.id}`, { incidents, syncedAt: new Date().toISOString() });
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
  };

  let failOnceOnM2 = true;
  const makeClient = (tok) => {
    const c = new FestoClient(tok);
    c.machines = async () => [m1, m2];
    c.bulkIncidents = async (machineId) => {
      tokensUsed.push({ machineId, tok });
      if (machineId === m2.id && failOnceOnM2) {
        failOnceOnM2 = false;
        throw new FestoError('expired', 401);
      }
      return [{
        id: id(machineId === m1.id ? 10 : 20),
        machineId,
        type: 'Incident',
        state: 'Closed',
        repairTasks: [{ id: id(machineId === m1.id ? 110 : 120), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
      }];
    };
    return c;
  };

  let refreshes = 0;
  const result = await syncDatabase(
    initialToken,
    () => {},
    new AbortController().signal,
    {
      store,
      createClient: makeClient,
      refreshToken: async () => {
        refreshes++;
        return { token: renewedToken, expiresIn: 3600 };
      },
    },
  );

  assert.equal(refreshes, 1);
  assert.equal(result.syncedMachines, 2);
  assert.deepEqual(result.diff, { inserted: 2, updated: 0, unchanged: 0, deleted: 0 });
  assert.deepEqual(tokensUsed, [
    { machineId: m1.id, tok: initialToken },
    { machineId: m2.id, tok: initialToken },
    { machineId: m2.id, tok: renewedToken },
  ]);
});

test('runScheduledSyncWithRetries retries transient errors and skips overlapping locked runs', async () => {
  const token = jwt({ iss: 'festo', sub: 'svc', aud: 'api' });
  const runs = [];
  let lockAvailable = true;
  let attempts = 0;

  const mockStore = {
    seq: 0,
    data: new Map(),
    async revision() { return String(++this.seq); },
    async read(account, machineId) { return this.data.get(`${account}:${machineId}`) ?? null; },
    async replace(account, machine, incidents) {
      this.data.set(`${account}:${machine.id}`, { incidents, syncedAt: new Date().toISOString() });
      return { applied: true, inserted: 0, updated: 0, unchanged: incidents.length, deleted: 0 };
    },
    async withAutoSyncLock(fn) {
      if (!lockAvailable) return { acquired: false };
      return { acquired: true, value: await fn() };
    },
    async startSyncRun(source) {
      const runId = String(runs.length + 1);
      runs.push({ id: runId, source, status: 'running' });
      return runId;
    },
    async finishSyncRun(runId, outcome) {
      const item = runs.find((r) => r.id === runId);
      Object.assign(item, outcome);
    },
  };

  const outcome = await runScheduledSyncWithRetries({
    env: { FESTO_SYNC_TOKEN: token, SYNC_MAX_RETRIES: '2', SYNC_RETRY_DELAY_SECONDS: '1' },
    store: mockStore,
    retryDelayMs: 5,
    log: () => {},
    createClient: (tok) => {
      const c = new FestoClient(tok);
      c.machines = async () => {
        attempts++;
        if (attempts === 1) throw new FestoError('upstream gateway timeout', 504);
        return [{ id: id(1), name: 'M1', number: '1' }];
      };
      c.bulkIncidents = async (machineId) => [{
        id: id(10),
        machineId,
        type: 'Incident',
        state: 'Open',
        repairTasks: [],
      }];
      return c;
    },
  });

  assert.equal(outcome.skipped, false);
  assert.equal(attempts, 2);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[1].status, 'succeeded');

  lockAvailable = false;
  const skipped = await runScheduledSyncWithRetries({
    env: { FESTO_SYNC_TOKEN: token },
    store: mockStore,
    log: () => {},
  });
  assert.deepEqual(skipped, { skipped: true });
});

test('planMachineSyncOrder sorts never-synced and stalest machines first and skips fresh checkpoints', () => {
  const m1 = { id: id(1), name: 'M1', number: '1' };
  const m2 = { id: id(2), name: 'M2', number: '2' };
  const m3 = { id: id(3), name: 'M3', number: '3' };
  const m4 = { id: id(4), name: 'M4', number: '4' };
  const syncMeta = new Map([
    [m1.id, { syncedAt: '2026-12-01T02:00:00.000Z', incidentCount: 4 }],
    [m2.id, { syncedAt: '2026-12-01T00:30:00.000Z', incidentCount: 2 }],
    [m4.id, { syncedAt: '2026-12-01T03:00:00.000Z', incidentCount: 1 }],
  ]);

  const fullPlan = planMachineSyncOrder([m1, m2, m3, m4], syncMeta);
  assert.deepEqual(fullPlan.pending.map((m) => m.id), [m3.id, m2.id, m1.id, m4.id]);
  assert.equal(fullPlan.skipped.length, 0);

  const resumePlan = planMachineSyncOrder([m1, m2, m3, m4], syncMeta, {
    skipSyncedSince: '2026-12-01T02:00:00.000Z',
  });
  assert.deepEqual(resumePlan.skipped.map((s) => s.machine.id), [m1.id, m4.id]);
  assert.deepEqual(resumePlan.pending.map((m) => m.id), [m3.id, m2.id]);
});

test('syncDatabase persists per-machine checkpoints and resumes cleanly across multiple interruptions', async () => {
  const m1 = { id: id(1), name: 'M1', number: '1' };
  const m2 = { id: id(2), name: 'M2', number: '2' };
  const m3 = { id: id(3), name: 'M3', number: '3' };
  const token = jwt({ iss: 'festo', sub: 'resume-user', aud: 'api' });

  let clock = Date.parse('2026-12-01T01:00:00.000Z');
  const nextTs = () => {
    clock += 1000;
    return new Date(clock).toISOString();
  };

  const runs = [];
  const data = new Map();
  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read(account, machineId) { return data.get(`${account}:${machineId}`) ?? null; },
    async replace(account, machine, incidents) {
      const syncedAt = nextTs();
      data.set(`${account}:${machine.id}`, { incidents, syncedAt });
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
    async machineSyncMeta(account) {
      const out = new Map();
      for (const [key, val] of data.entries()) {
        if (key.startsWith(`${account}:`)) {
          out.set(key.slice(account.length + 1), { syncedAt: val.syncedAt, incidentCount: val.incidents.length });
        }
      }
      return out;
    },
    async startSyncRun(triggerSource, accountKey = null, checkpointSince = null) {
      const startedAt = nextTs();
      const run = {
        id: String(runs.length + 1),
        triggerSource,
        accountKey,
        status: 'running',
        machinesTotal: 0,
        machinesSynced: 0,
        machinesSkipped: 0,
        incidentsTotal: 0,
        diff: { inserted: 0, updated: 0, unchanged: 0, deleted: 0 },
        lastMachineId: null,
        lastMachineName: null,
        lastSyncedAt: null,
        checkpointSince,
        startedAt,
        updatedAt: startedAt,
        finishedAt: null,
        errorMessage: null,
      };
      runs.push(run);
      return run.id;
    },
    async updateSyncRunProgress(runId, progress) {
      const run = runs.find((r) => r.id === runId);
      for (const [k, v] of Object.entries(progress)) {
        if (v !== undefined && v !== null) run[k] = v;
      }
      run.updatedAt = nextTs();
    },
    async finishSyncRun(runId, outcome) {
      const run = runs.find((r) => r.id === runId);
      for (const [k, v] of Object.entries(outcome)) {
        if (v !== undefined && v !== null) run[k] = v;
      }
      run.updatedAt = nextTs();
      run.finishedAt = run.updatedAt;
    },
    async latestIncompleteRun(accountKey, excludeRunId = null) {
      const candidates = runs.filter((r) => r.accountKey === accountKey && r.id !== excludeRunId);
      const latest = candidates.at(-1);
      if (!latest || latest.status === 'succeeded') return null;
      const completed = latest.machinesSynced + latest.machinesSkipped;
      if (completed <= 0 && !latest.checkpointSince) return null;
      if (latest.machinesTotal > 0 && completed >= latest.machinesTotal) return null;
      return structuredClone(latest);
    },
    async latestSyncRun() { return runs.at(-1) ? structuredClone(runs.at(-1)) : null; },
    async latestScheduledRun() { return null; },
    async machineSyncSummary() {
      const times = [...data.values()].map((v) => v.syncedAt).sort();
      return {
        syncedMachines: times.length,
        oldestSyncedAt: times[0] ?? null,
        newestSyncedAt: times.at(-1) ?? null,
      };
    },
  };

  const makeClient = (failOnMachineId, fetched) => {
    const c = new FestoClient(token);
    c.machines = async () => [m1, m2, m3];
    c.bulkIncidents = async (machineId) => {
      fetched.push(machineId);
      if (machineId === failOnMachineId) throw new FestoError('upstream timeout', 504);
      return [{
        id: id(100 + Number(machineId.slice(-2))),
        machineId,
        type: 'Incident',
        state: 'Closed',
        repairTasks: [{ id: id(200 + Number(machineId.slice(-2))), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
      }];
    };
    return c;
  };

  // Run 1: fails on m2 after syncing m1 (concurrency: 1 for deterministic sequential checkpoint assertions).
  const fetched1 = [];
  await assert.rejects(
    () => syncDatabase(token, () => {}, new AbortController().signal, {
      store,
      client: makeClient(m2.id, fetched1),
      triggerSource: 'manual',
      concurrency: 1,
    }),
    /upstream timeout/,
  );
  assert.deepEqual(fetched1, [m1.id, m2.id]);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[0].machinesTotal, 3);
  assert.equal(runs[0].machinesSynced, 1);
  assert.equal(runs[0].lastMachineId, m1.id);
  assert.equal(runs[0].lastMachineName, 'M1');
  assert.ok(runs[0].finishedAt);

  const statusAfterRun1 = await readAutoSyncStatus({}, new Date(), store);
  assert.equal(statusAfterRun1.resumableRun?.remainingMachines, 2);
  assert.equal(statusAfterRun1.resumableRun?.machinesCompleted, 1);
  assert.equal(statusAfterRun1.machineSummary?.syncedMachines, 1);

  // Run 2 (resume): skips m1, syncs m2, fails on m3. Inherits Run 1's startedAt as checkpointSince!
  const fetched2 = [];
  await assert.rejects(
    () => syncDatabase(token, () => {}, new AbortController().signal, {
      store,
      client: makeClient(m3.id, fetched2),
      triggerSource: 'manual',
      mode: 'resume',
      concurrency: 1,
    }),
    /upstream timeout/,
  );
  assert.deepEqual(fetched2, [m2.id, m3.id]);
  assert.equal(runs[1].status, 'failed');
  assert.equal(runs[1].machinesSkipped, 1);
  assert.equal(runs[1].machinesSynced, 1);
  assert.equal(runs[1].checkpointSince, runs[0].startedAt);
  assert.equal(runs[1].lastMachineId, m2.id);

  // Run 3 (resume): inherits original checkpointSince, skips m1 & m2, syncs only m3, succeeds!
  const fetched3 = [];
  const res3 = await syncDatabase(token, () => {}, new AbortController().signal, {
    store,
    client: makeClient(null, fetched3),
    triggerSource: 'manual',
    mode: 'resume',
  });
  assert.deepEqual(fetched3, [m3.id]);
  assert.equal(res3.skippedMachines, 2);
  assert.equal(res3.syncedMachines, 1);
  assert.equal(res3.incidents, 3);
  assert.equal(runs[2].status, 'succeeded');
  assert.equal(runs[2].checkpointSince, runs[0].startedAt);
  assert.ok(runs[2].finishedAt);

  const statusAfterRun3 = await readAutoSyncStatus({}, new Date(), store);
  assert.equal(statusAfterRun3.resumableRun, null);
  assert.equal(statusAfterRun3.lastSyncRun?.status, 'succeeded');
  assert.equal(statusAfterRun3.machineSummary?.syncedMachines, 3);
  assert.equal(toResumableSyncRun(statusAfterRun3.lastSyncRun), null);

  // Scheduled retry also skips already-synced machines within same retry cycle:
  const fetched4 = [];
  const res4 = await syncDatabase(token, () => {}, new AbortController().signal, {
    store,
    client: makeClient(null, fetched4),
    triggerSource: 'manual',
    mode: 'full',
    skipSyncedWithinMinutes: 60 * 24 * 365 * 10, // huge window skips all recently synced machines
  });
  // Clock in test data was fixed to 2026-12-01T01:00:xxZ which is within 10 years of current time:
  assert.equal(res4.skippedMachines, 3);
  assert.equal(res4.syncedMachines, 0);
  assert.deepEqual(fetched4, []);
});

test('resolveSyncConcurrency clamps explicit values and SYNC_CONCURRENCY env var', () => {
  assert.equal(resolveSyncConcurrency(undefined, {}), 5);
  assert.equal(resolveSyncConcurrency(1, {}), 1);
  assert.equal(resolveSyncConcurrency(4, {}), 4);
  assert.equal(resolveSyncConcurrency(99, {}), 10);
  assert.equal(resolveSyncConcurrency(0, {}), 5);
  assert.equal(resolveSyncConcurrency(undefined, { SYNC_CONCURRENCY: '2' }), 2);
  assert.equal(resolveSyncConcurrency(undefined, { SYNC_CONCURRENCY: '12' }), 10);
  assert.equal(resolveSyncConcurrency(undefined, { SYNC_CONCURRENCY: 'invalid' }), 5);
  assert.equal(resolveSyncConcurrency(2, { SYNC_CONCURRENCY: '7' }), 2);
});

test('syncDatabase pipelines machines concurrently and skips redundant post-write reads', async () => {
  const machines = [1, 2, 3, 4, 5].map((n) => ({ id: id(n), name: `M${n}`, number: String(n) }));
  const token = jwt({ iss: 'festo', sub: 'pipeline-user', aud: 'api' });

  let inFlight = 0;
  let maxInFlight = 0;
  let storeReads = 0;
  const written = new Map();

  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read(account, machineId) {
      storeReads++;
      return written.get(`${account}:${machineId}`) ?? null;
    },
    async replace(account, machine, incidents) {
      written.set(`${account}:${machine.id}`, { incidents, syncedAt: new Date().toISOString() });
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
  };

  const client = new FestoClient(token);
  client.machines = async () => machines;
  client.bulkIncidents = async (machineId) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(25);
    inFlight--;
    const n = Number(machineId.slice(-2));
    return [{
      id: id(100 + n),
      machineId,
      type: 'Incident',
      state: 'Closed',
      repairTasks: [{ id: id(200 + n), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
    }];
  };

  const result = await syncDatabase(token, () => {}, new AbortController().signal, {
    store,
    client,
    concurrency: 3,
  });

  assert.equal(maxInFlight, 3);
  assert.equal(result.syncedMachines, 5);
  assert.equal(result.incidents, 5);
  assert.equal(storeReads, 0);
  assert.deepEqual(result.diff, { inserted: 5, updated: 0, unchanged: 0, deleted: 0 });

  // When a newer concurrent revision won (applied: false), readThroughMachine must re-read the winning snapshot.
  const winningIncident = {
    id: id(999),
    machineId: machines[0].id,
    type: 'Incident',
    state: 'Open',
    repairTasks: [{ id: id(998), createdAt: '2026-11-01T00:00:00Z', result: 'Success' }],
  };
  let conflictReads = 0;
  const conflictStore = {
    async revision() { return '1'; },
    async read() {
      conflictReads++;
      return { incidents: [winningIncident], syncedAt: '2026-12-01T00:00:00.000Z' };
    },
    async replace() {
      return { applied: false, inserted: 0, updated: 0, unchanged: 0, deleted: 0 };
    },
  };
  const conflictResult = await readThroughMachine(
    conflictStore,
    'acct',
    client,
    new MachineLoader(),
    machines[0],
    true,
    () => {},
  );
  assert.equal(conflictReads, 1);
  assert.deepEqual(conflictResult.incidents, [winningIncident]);
  assert.equal(conflictResult.syncedAt, '2026-12-01T00:00:00.000Z');
});

test('syncDatabase coalesces concurrent 401 token refreshes into a single-flight renewal', async () => {
  const machines = [1, 2, 3].map((n) => ({ id: id(n), name: `M${n}`, number: String(n) }));
  const initialToken = jwt({ iss: 'festo', sub: 'concurrent-401', aud: 'api', exp: 1 });
  const renewedToken = jwt({ iss: 'festo', sub: 'concurrent-401', aud: 'api', exp: 2 });

  let initialArrivals = 0;
  let releaseBarrier;
  const allArrived = new Promise((resolve) => { releaseBarrier = resolve; });

  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read() { throw new Error('store.read should not be called when applied=true'); },
    async replace(_account, _machine, incidents) {
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
  };

  const makeClient = (tok) => {
    const c = new FestoClient(tok);
    c.machines = async () => machines;
    c.bulkIncidents = async (machineId) => {
      if (tok === initialToken) {
        initialArrivals++;
        if (initialArrivals === 3) releaseBarrier();
        await allArrived;
        throw new FestoError('expired', 401);
      }
      const n = Number(machineId.slice(-2));
      return [{
        id: id(300 + n),
        machineId,
        type: 'Incident',
        state: 'Closed',
        repairTasks: [{ id: id(400 + n), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
      }];
    };
    return c;
  };

  let refreshes = 0;
  const result = await syncDatabase(initialToken, () => {}, new AbortController().signal, {
    store,
    createClient: makeClient,
    concurrency: 3,
    refreshToken: async () => {
      refreshes++;
      await delay(15);
      return { token: renewedToken, expiresIn: 3600 };
    },
  });

  assert.equal(refreshes, 1);
  assert.equal(result.syncedMachines, 3);
  assert.equal(result.incidents, 3);
});

test('syncDatabase stops launching queued machines on error while letting in-flight healthy machines commit', async () => {
  const machines = [1, 2, 3, 4, 5].map((n) => ({ id: id(n), name: `M${n}`, number: String(n) }));
  const token = jwt({ iss: 'festo', sub: 'partial-fail', aud: 'api' });

  const fetched = [];
  const committed = new Set();
  const runs = [];
  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read() { return null; },
    async replace(_account, machine, incidents) {
      committed.add(machine.id);
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
    async startSyncRun() {
      const run = { id: '1', status: 'running', machinesSynced: 0 };
      runs.push(run);
      return run.id;
    },
    async updateSyncRunProgress(runId, progress) {
      Object.assign(runs.find((r) => r.id === runId), progress);
    },
    async finishSyncRun(runId, outcome) {
      Object.assign(runs.find((r) => r.id === runId), outcome);
    },
  };

  const client = new FestoClient(token);
  client.machines = async () => machines;
  client.bulkIncidents = async (machineId) => {
    fetched.push(machineId);
    if (machineId === machines[1].id) {
      await delay(10);
      throw new FestoError('m2 failed', 504);
    }
    await delay(35);
    const n = Number(machineId.slice(-2));
    return [{
      id: id(500 + n),
      machineId,
      type: 'Incident',
      state: 'Closed',
      repairTasks: [{ id: id(600 + n), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
    }];
  };

  await assert.rejects(
    () => syncDatabase(token, () => {}, new AbortController().signal, {
      store,
      client,
      concurrency: 2,
    }),
    /m2 failed/,
  );

  // Only the two initial in-flight machines were fetched; m3..m5 were never started.
  assert.deepEqual(fetched, [machines[0].id, machines[1].id]);
  // In-flight healthy m1 finished committing cleanly.
  assert.equal(committed.has(machines[0].id), true);
  assert.equal(committed.has(machines[1].id), false);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[0].machinesSynced, 1);
});

test('syncDatabase uses Export 2.0 multi-machine JSON batch export and cleans up export job', async () => {
  const m1 = { id: id(1), name: 'M1', number: '1' };
  const m2 = { id: id(2), name: 'M2', number: '2' };
  const m3 = { id: id(3), name: 'M3', number: '3' }; // empty machine
  const exportJobId = id(900);
  const blobUrl = 'https://festotest.blob.core.windows.net/exports/batch-sync.json?sig=ok';
  const token = jwt({ iss: 'festo', sub: 'export2-user', aud: 'api' });

  const written = new Map();
  const store = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read() { return null; },
    async replace(account, machine, incidents) {
      written.set(`${account}:${machine.id}`, incidents);
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
  };

  let polls = 0;
  let deleted = false;
  let createdPayload = null;
  const client = new FestoClient(token, {
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.href === blobUrl) {
        assert.equal(new Headers(init.headers).get('authorization'), null);
        return Response.json([
          {
            id: id(101),
            machine: m1,
            type: 'Incident',
            state: 'Closed',
            customFields: [],
            repairTasks: [{ id: id(201), createdAt: '2026-10-01T00:00:00Z', result: 'Success', customFields: [] }],
          },
          {
            id: id(102),
            machine: m2,
            type: 'Incident',
            state: 'Open',
            customFields: [],
            repairTasks: [],
          },
        ]);
      }
      if (url.pathname.endsWith('/machines')) {
        return Response.json({ items: [m1, m2, m3], total: 3 });
      }
      if (url.pathname.endsWith('/export/incidents') && init.method === 'POST') {
        createdPayload = JSON.parse(init.body);
        return Response.json({ id: exportJobId }, { status: 201 });
      }
      if (url.pathname.endsWith(`/export/incidents/${exportJobId}`)) {
        polls++;
        if (polls === 1) {
          return Response.json({ id: exportJobId, state: 'Running', result: null });
        }
        return Response.json({
          id: exportJobId,
          state: 'Done',
          result: { fileName: 'easyfetch-incidents.json', url: blobUrl },
        });
      }
      if (url.pathname.endsWith(`/export/${exportJobId}`) && init.method === 'DELETE') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected URL ${url.pathname} (${init.method})`);
    },
  });

  const result = await syncDatabase(token, () => {}, new AbortController().signal, {
    store,
    client,
  });

  assert.deepEqual(createdPayload, {
    machineIds: [m1.id, m2.id, m3.id],
    fileType: 'Json',
    fileGrouping: 'Single',
    fileGroupingBy: 'None',
    fileName: 'easyfetch-incidents',
    types: ['Incidents'],
  });
  assert.equal(polls, 2);
  assert.equal(deleted, true);
  assert.equal(result.syncedMachines, 3);
  assert.equal(result.incidents, 2);
  assert.equal(written.get(`${token ? 'festo:export2-user' : ''}`) ?? undefined, undefined);
  // Check exact counts saved per machine including explicit empty snapshot for m3:
  assert.equal([...written.values()].filter((list) => list.length === 1).length, 2);
  assert.equal([...written.values()].filter((list) => list.length === 0).length, 1);
});

test('syncDatabase cascades Export 2.0 (500) -> machineLogs blob -> standard query with single-shot probe', async () => {
  const machines = [1, 2, 3].map((n) => ({ id: id(n), name: `M${n}`, number: String(n) }));
  const token = jwt({ iss: 'festo', sub: 'cascade-user', aud: 'api' });

  // Case A: Export 2.0 returns 500 and /export/incidents returns 500, but /export/machineLogs succeeds.
  const callsA = [];
  const storeA = {
    seq: 0,
    async revision() { return String(++this.seq); },
    async read() { return null; },
    async replace(_a, _m, incidents) {
      return { applied: true, inserted: incidents.length, updated: 0, unchanged: 0, deleted: 0 };
    },
  };
  const clientA = new FestoClient(token, {
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      callsA.push(`${init.method ?? 'GET'} ${url.pathname}${url.search}`);
      if (url.pathname.endsWith('/machines')) return Response.json({ items: machines, total: 3 });
      if (url.pathname.endsWith('/export/incidents')) return new Response('', { status: 500 });
      if (url.pathname.endsWith('/export/machineLogs')) {
        assert.equal(url.searchParams.get('types'), 'incident');
        const mid = url.pathname.split('/')[5];
        return Response.json([{
          id: id(400 + Number(mid.slice(-2))),
          machineId: mid,
          type: 'Incident',
          state: 'Closed',
          customFields: [],
          repairTasks: [{ id: id(500 + Number(mid.slice(-2))), createdAt: '2026-10-01T00:00:00Z', result: 'Success', customFields: [] }],
        }]);
      }
      throw new Error(`Unexpected ${url.pathname}`);
    },
  });
  const resA = await syncDatabase(token, () => {}, new AbortController().signal, {
    store: storeA,
    client: clientA,
    concurrency: 3,
  });
  assert.equal(resA.syncedMachines, 3);
  assert.equal(resA.incidents, 3);
  // Single-shot probe ensures legacy /export/incidents is tried only once across all 3 concurrent workers:
  assert.equal(callsA.filter((c) => c.startsWith('GET ') && c.endsWith('/export/incidents')).length, 1);
  assert.equal(callsA.filter((c) => c.includes('/export/machineLogs')).length, 3);

  // Case B: ALL bulk endpoints return 500 -> single probe, then fast standard query finishes all 3 machines.
  const callsB = [];
  const resB = await syncDatabase(token, () => {}, new AbortController().signal, {
    store: storeA,
    concurrency: 3,
    client: new FestoClient(token, {
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        callsB.push(`${init.method ?? 'GET'} ${url.pathname}`);
        if (url.pathname.endsWith('/machines')) return Response.json({ items: machines, total: 3 });
        if (url.pathname.includes('/export/')) return new Response('', { status: 500 });
        if (url.pathname.endsWith('/incidents')) {
          const mid = url.searchParams.get('machineId');
          const iid = id(600 + Number(mid.slice(-2)));
          return Response.json({
            items: [{ id: iid, machineId: mid, type: 'Incident', state: 'Closed', number: 1 }],
            offset: 0,
            total: 1,
          });
        }
        if (url.pathname.includes('/incidents/')) {
          const iid = url.pathname.split('/').at(-1);
          const n = Number(iid.slice(-3)) - 600;
          return Response.json({
            id: iid,
            machineId: id(n),
            type: 'Incident',
            state: 'Closed',
            repairTasks: [{ id: id(700 + n), createdAt: '2026-10-01T00:00:00Z', result: 'Success' }],
          });
        }
        throw new Error(`Unexpected ${url.pathname}`);
      },
    }),
  });
  assert.equal(resB.syncedMachines, 3);
  assert.equal(resB.incidents, 3);
  // Probed once for Export 2.0 POST, once for /export/incidents GET, once for /export/machineLogs GET:
  assert.equal(callsB.filter((c) => c.startsWith('POST ') && c.endsWith('/export/incidents')).length, 1);
  assert.equal(callsB.filter((c) => c.startsWith('GET ') && c.endsWith('/export/incidents')).length, 1);
  assert.equal(callsB.filter((c) => c.includes('/export/machineLogs')).length, 1);
});
