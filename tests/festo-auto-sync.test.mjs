import assert from 'node:assert/strict';
import test from 'node:test';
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
import { planMachineSyncOrder, syncDatabase } from '../src/lib/festo/cached-repairs.ts';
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

  // Run 1: fails on m2 after syncing m1.
  const fetched1 = [];
  await assert.rejects(
    () => syncDatabase(token, () => {}, new AbortController().signal, {
      store,
      client: makeClient(m2.id, fetched1),
      triggerSource: 'manual',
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
