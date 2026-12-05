const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { FileAccessPolicyStore, RedisAccessPolicyStore } = require('../../dist/ai/access/access-policy-store');
const { createEmptyAccessPolicySnapshot } = require('../../dist/ai/access/access-policy.interface');
const { QuotaService } = require('../../dist/ai/governance/quota.service');
const { InMemoryQuotaStore, RedisQuotaStore } = require('../../dist/ai/governance/quota-store');
const { CheckpointService } = require('../../dist/ai/memory/checkpoint.service');
const { OptimisticLockError } = require('../../dist/ai/store/internal/db-lock');
const { LongTermMemoryService } = require('../../dist/ai/memory/long-term-memory.service');
const { InMemoryLongTermMemoryStore } = require('../../dist/ai/memory/long-term-memory.store');
const { AiController } = require('../../dist/ai/ai.controller');
const { createAtomicRedis } = require('../helpers/atomic-redis');

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const config = options => ({ get: key => key === 'ai.quota' ? { enabled: true, ...options } : undefined });

describe('Concurrent policy, quota and memory regressions', () => {
  it('keeps revocation when independent Redis or file policy instances update concurrently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flico-policy-cas-'));
    try {
      const redis = createAtomicRedis();
      for (const [a, b] of [
        [new RedisAccessPolicyStore(redis), new RedisAccessPolicyStore(redis)],
        [new FileAccessPolicyStore(join(dir, 'policy.json')), new FileAccessPolicyStore(join(dir, 'policy.json'))],
      ]) {
        const initial = createEmptyAccessPolicySnapshot();
        initial.keys.fixture = { keyId: 'fixture', scope: 'tenant', enabled: true };
        await a.save(initial);
        const loaded = deferred(), resume = deferred();
        const otherUpdate = a.update(async snapshot => {
          loaded.resolve(); await resume.promise;
          snapshot.scopes.extra = { scope: 'extra', enabled: true };
        });
        await loaded.promise;
        const revoke = b.update(snapshot => { snapshot.keys.fixture.enabled = false; });
        await delay(10); resume.resolve(); await Promise.all([otherUpdate, revoke]);
        const final = await b.load();
        assert.equal(final.keys.fixture.enabled, false);
        assert.equal(final.scopes.extra.enabled, true);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('separates same user IDs in different tenants for usage and rate limits', async () => {
    const quota = new QuotaService(config({ default: { dailyTokens: 100 } }), new InMemoryQuotaStore());
    const a = { scope: 'a', userId: '42', accessQuota: { dailyTokens: 100, qps: 1 } };
    const b = { ...a, scope: 'b' };
    await quota.recordUsage(a, { tokens: 100 });
    assert.equal((await quota.checkAndConsumeRequest(a)).allowed, false);
    assert.equal((await quota.checkAndConsumeRequest(b)).allowed, true);
    const status = await quota.getQuotaStatus(b);
    assert.equal(status.used.tokens, 0);
    assert.equal(status.subject, 'user:["b","42"]');
  });

  it('atomically settles Redis quota despite errors before commit and lost replies after commit', async () => {
    for (const fault of ['failEvalBefore', 'failEvalAfter']) {
      const redis = createAtomicRedis();
      const quota = new QuotaService(config({ budgetMode: 'hard', default: { dailyTokens: 200 } }), new RedisQuotaStore(redis));
      const ctx = { scope: 'fixture' };
      const first = (await quota.reserveBudget(ctx, { tokens: 70 })).reservation;
      const second = (await quota.reserveBudget(ctx, { tokens: 40 })).reservation;
      const copy = structuredClone(first);
      redis[fault] = true;
      await assert.rejects(quota.settleReservation(first, { tokens: 30 }), /Redis/);
      await quota.settleReservation(first, { tokens: 30 });
      await quota.settleReservation(copy, { tokens: 30 });
      const status = await quota.getQuotaStatus(ctx);
      assert.equal(status.used.tokens, 30);
      assert.equal(status.reserved.tokens, 40);
      await quota.settleReservation(second, {});
    }
  });

  it('refuses non-atomic Redis clients for policy updates and hard-budget settlement', async () => {
    const redis = createAtomicRedis(); delete redis.eval;
    await assert.rejects(new RedisAccessPolicyStore(redis).update(() => {}), /EVAL/);
    await assert.rejects(new RedisQuotaStore(redis).settleDailyUsage('x', '2026-12-05', {}, { tokens: 30 }), /EVAL/);
  });

  it('preserves checkpoint versions and rejects conflicting optimistic writes', async () => {
    let state = { threadId: 'fixture', messages: [], version: 7, updatedAt: 1 };
    const versions = [];
    const store = {
      supportsOptimisticConcurrency: true,
      runTurn: async (_id, task) => task(),
      load: async () => structuredClone(state),
      save: async (next, options) => {
        versions.push(options.expectedVersion);
        if (options.expectedVersion !== state.version) throw new OptimisticLockError('conflict');
        state = structuredClone({ ...next, version: state.version + 1 });
      },
    };
    const a = new CheckpointService(store), b = new CheckpointService(store);
    const snapshots = await Promise.all([a.load('fixture'), b.load('fixture')]);
    assert.deepEqual(snapshots.map(s => s.version), [7, 7]);
    const results = await Promise.allSettled(snapshots.map((s, index) =>
      (index ? b : a).save({ ...s, messages: [{ role: 'user', content: String(index) }] })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
    assert.deepEqual(versions, [7, 7]);
    assert.equal(state.version, 8);
  });

  it('renews a running Chat reservation while abandoned reservations can still expire', async () => {
    const cfg = config({ budgetMode: 'hard', default: { dailyTokens: 100 }, reservationTtlMs: 90 });
    const quota = new QuotaService(cfg, new InMemoryQuotaStore());
    const started = deferred(), resume = deferred();
    const planner = { chat: async (_messages, options) => {
      started.resolve(); await resume.promise;
      assert.equal(options.signal.aborted, false);
      return { output: 'ok', usage: { inputTokens: 10, outputTokens: 40, totalTokens: 50 } };
    } };
    const controller = new AiController({}, {}, {}, {}, cfg, undefined, undefined, planner, undefined, undefined, undefined, quota);
    const task = controller.chat({ message: 'hi' }, { agentRunAccess: { scope: 'fixture' } });
    await started.promise;
    try {
      await delay(240);
      const next = await quota.reserveBudget({ scope: 'fixture' }, { tokens: 80, minTokens: 80 });
      assert.equal(next.allowed, false);
    } finally { resume.resolve(); await task; }
    const status = await quota.getQuotaStatus({ scope: 'fixture' });
    assert.equal(status.used.tokens, 50); assert.equal(status.reserved?.tokens ?? 0, 0);
    const abandoned = await quota.reserveBudget({ scope: 'abandoned' }, { tokens: 80, minTokens: 80 });
    assert.equal(abandoned.allowed, true);
    await delay(120);
    assert.equal((await quota.reserveBudget({ scope: 'abandoned' }, { tokens: 80, minTokens: 80 })).allowed, true);
  });

  it('rejects expired reservations before invocation and aborts active calls on renewal failure', async () => {
    const store = new InMemoryQuotaStore();
    const quota = new QuotaService(config({ budgetMode: 'hard', default: { dailyTokens: 100 }, reservationTtlMs: 90 }), store);
    const expired = (await quota.reserveBudget({ scope: 'expired' }, { tokens: 80 })).reservation;
    await delay(120);
    await assert.rejects(quota.maintainReservation(expired), err => err.code === 'QUOTA_RESERVATION_LOST');
    const active = (await quota.reserveBudget({ scope: 'active' }, { tokens: 80 })).reservation;
    const lease = await quota.maintainReservation(active);
    try {
      const aborted = new Promise(resolve => lease.signal.addEventListener('abort', () => resolve(true), { once: true }));
      store.renewDailyReservation = async () => { throw new Error('store unavailable'); };
      assert.equal(await Promise.race([aborted, delay(500, false)]), true);
      assert.equal(lease.signal.reason.code, 'QUOTA_RESERVATION_LOST');
    } finally {
      lease.stop();
      await quota.settleReservation(active, {});
    }
  });

  it('blocks an old extractor after a single fact is deleted by another instance', async () => {
    const cfg = { get: key => key === 'ai.memory.longTerm' ? { enabled: true, mode: 'llm', asyncExtraction: true } : undefined };
    const store = new InMemoryLongTermMemoryStore();
    const a = new LongTermMemoryService(cfg, store), b = new LongTermMemoryService(cfg, store);
    const fact = await a.upsertFact({ scope: 'fixture', userId: 'u', category: 'preference', content: 'prefer concise answers' });
    await a.upsertFact({ scope: 'fixture', userId: 'u', category: 'goal', content: 'learn TypeScript' });
    const started = deferred(), resume = deferred();
    a.scheduleExtraction({ scope: 'fixture', userId: 'u', userText: 'remember my preference', assistantOutput: 'ok', extractor: async () => {
      started.resolve(); await resume.promise;
      return JSON.stringify([{ category: 'preference', content: fact.content }]);
    } });
    await started.promise;
    assert.equal(await b.deleteFact('fixture', 'u', fact.id), true);
    resume.resolve(); await a.flushPendingExtractions();
    const profile = await b.getProfile('fixture', 'u');
    assert.deepEqual(profile.facts.map(f => f.content), ['learn TypeScript']);
    // An explicit subsequent user edit is allowed to restore the preference.
    await b.upsertFact({ scope: 'fixture', userId: 'u', category: 'preference', content: fact.content });
    assert.equal((await b.getProfile('fixture', 'u')).facts.length, 2);
  });
});
