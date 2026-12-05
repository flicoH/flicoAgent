const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const root = require('node:path').resolve(__dirname, '../../dist');
const { ApiSignGuard } = require(`${root}/common/guards/api-sign.guard`);
const { McpController } = require(`${root}/ai/mcp/mcp.controller`);
const { AccessController } = require(`${root}/ai/access/access.controller`);
const { AccessControlService } = require(`${root}/ai/access/access-control.service`);
const { InMemoryAccessPolicyStore } = require(`${root}/ai/access/access-policy-store`);
const { TriggerService } = require(`${root}/ai/trigger/trigger.service`);
const { TriggerController } = require(`${root}/ai/trigger/trigger.controller`);
const { InMemoryTriggerStore } = require(`${root}/ai/trigger/trigger-store`);
const { RunLeaseService } = require(`${root}/ai/runtime/services/run-lease.service`);
const { RunSchedulerService } = require(`${root}/ai/runtime/services/run-scheduler.service`);
const { InMemoryJobStore } = require(`${root}/ai/runtime/jobs/job-store`);
const { RunApprovalService } = require(`${root}/ai/runtime/services/run-approval.service`);
const { LangGraphOrchestratorService } = require(`${root}/ai/runtime/langgraph/langgraph-orchestrator.service`);
const { captureAgentDefinitionSnapshot, validateApprovalResumeCompatibility } = require(`${root}/ai/runtime/internal/definition-version`);
const config = entries => ({ get: key => entries[key] });
function request(path) {
  const s_t = String(Date.now());
  return { method: 'POST', path, headers: { s_t, s_sign: createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${s_t}`).digest('hex') }, ip: '203.0.113.25', socket: { remoteAddress: '203.0.113.25' } };
}
const context = req => ({ switchToHttp: () => ({ getRequest: () => req }) });
async function main() {
  const authCfg = config({ 'ai.access': { keys: { production: { secret: 'production-secret', scope: 'tenant-a' } } } });
  const guard = new ApiSignGuard(authCfg);
  const refresh = request('/api/ai/mcp/servers/demo/refresh');
  await assert.rejects(async () => guard.canActivate(context(refresh)));
  await assert.rejects(async () => guard.canActivate(context(request('/api/ai/mcp/servers/demo/reconnect'))));
  let refreshCalls = 0;
  const mcp = new McpController({ getClient: () => ({}), refreshServerTools: async () => { refreshCalls++; return {}; } }, {});
  await assert.rejects(mcp.refreshServerTools('demo', refresh));
  assert.equal(refreshCalls, 0); assert.equal(refresh.agentRunAccess, undefined);

  const emptyCfg = config({});
  const policyStore = new InMemoryAccessPolicyStore();
  const access = new AccessControlService(emptyCfg, policyStore);
  const remote = request('/api/ai/access/scopes');
  assert.equal(await new ApiSignGuard(emptyCfg, undefined, access).canActivate(context(remote)), true);
  await assert.rejects(new AccessController(access).createOrUpdateScope({ scope: 'remote-created', enabled: true }, remote));
  const result = { data: { scope: null } };

  const agent = { name: 'audit', skills: [], tools: [], prompt: 'hello', workflow: 'guarded-flow' };
  const snapshot = captureAgentDefinitionSnapshot({ agent });
  const changed = { ...agent, workflow: 'unguarded-flow' };
  const currentSnapshot = captureAgentDefinitionSnapshot({ agent: changed });
  const args = { snapshot, currentAgent: changed, currentSnapshot, pendingToolCalls: [], pendingIndex: 0, validateInput: () => null, resolveCapability: () => null };
  const pinned = validateApprovalResumeCompatibility({ ...args, policy: 'pinned' });
  const strict = validateApprovalResumeCompatibility({ ...args, policy: 'strict' });
  assert.equal(pinned.compatible, false); assert.equal(strict.compatible, false);

  const triggerStore = new InMemoryTriggerStore();
  const a = new TriggerService(emptyCfg, {}, triggerStore), b = new TriggerService(emptyCfg, {}, triggerStore);
  try {
    await Promise.all([a.syncFromStore(), b.syncFromStore()]);
    await new TriggerController(a).upsertWebhook({ id: 'shared-id', agent: 'audit', secret: 'tenant-a-secret' }, { agentRunAccess: { scope: 'tenant-a', ingest: true } });
    await assert.rejects(new TriggerController(b).upsertWebhook({ id: 'shared-id', agent: 'audit', secret: 'tenant-b-secret' }, { agentRunAccess: { scope: 'tenant-b', ingest: true } }));
    const saved = (await triggerStore.loadState()).webhooks[0].config;
    assert.equal(saved.scope, 'tenant-a'); assert.equal(saved.secret, 'tenant-a-secret');
  } finally { await Promise.all([a.onModuleDestroy(), b.onModuleDestroy()]); }

  const failedStore = new InMemoryTriggerStore();
  failedStore.saveWebhookTrigger = async () => { throw new Error('database unavailable'); };
  const failedService = new TriggerService(emptyCfg, {}, failedStore);
  try {
    await assert.rejects(new TriggerController(failedService).upsertWebhook({ id: 'lost', agent: 'audit', secret: 'secret' }, { agentRunAccess: { scope: 'tenant-a', ingest: true } }));
    const saved = { success: false };
    assert.equal(failedService.listTriggers({ scope: 'tenant-a' }).webhooks.length, 0); assert.equal((await failedStore.loadState()).webhooks.length, 0);
  } finally { await failedService.onModuleDestroy(); }

  const leaseCfg = config({ 'ai.runtime.runLeaseTtlMs': 200 });
  const ttl = 200;
  let record;
  const lease = new RunLeaseService({ load: async () => { throw new Error('partition'); }, updateRun: async () => {} }, leaseCfg);
  const controller = new AbortController();
  lease.registerController('lease-audit', controller); lease.startRunLease('lease-audit');
  try {
    await delay(ttl + 160);
    assert.equal(controller.signal.aborted, true);
  } finally { lease.dispose(); }

  const jobs = new InMemoryJobStore();
  const schedulerLease = new RunLeaseService(undefined, leaseCfg);
  const scheduler = new RunSchedulerService(schedulerLease, leaseCfg, jobs);
  let resume, started;
  const running = new Promise(resolve => { resume = resolve; });
  const invoked = new Promise(resolve => { started = resolve; });
  let firstSignal;
  scheduler.configureHandler({ execute: async (_job, signal) => { firstSignal ??= signal; started(); await running; } });
  try {
    record = await scheduler.enqueueJob({ runId: 'job-audit', kind: 'run', agent: 'audit', input: 'hi', threadId: 'thread' });
    jobs.renewLease = async () => { throw new Error('partition'); };
    await scheduler.drainNow(); await invoked; scheduler.stopPolling(); await delay(ttl + 160);
    const second = await jobs.claimNext('worker-b', ttl);
    assert.equal(second.claimed.runId, record.runId); assert.equal(firstSignal.aborted, true);
  } finally { scheduler.dispose(); resume(); schedulerLease.dispose(); }

  const fullCfg = config({ 'ai.runtime.jobs': { maxQueuedRuns: 1 } });
  let paused = { runId: 'approval-audit', agent: 'audit', input: 'hi', threadId: 'thread', status: 'waiting_approval', steps: [], approval: { id: 'approval-1', name: 'write', input: {} }, continuation: { iteration: 1, toolCalls: [], pendingIndex: 0, pendingCallId: 'call-1' } };
  const trace = {
    load: async () => structuredClone(paused),
    updateRun: async (_id, mutate) => { const draft = structuredClone(paused); await mutate(draft); paused = draft; return structuredClone(paused); },
  };
  const approvalLease = new RunLeaseService(trace, fullCfg);
  const fullStore = new InMemoryJobStore();
  const fullScheduler = new RunSchedulerService(approvalLease, fullCfg, fullStore);
  await fullScheduler.enqueueJob({ runId: 'queue-blocker', kind: 'run', agent: 'audit', input: 'hi', threadId: 'thread' });
  const orch = Object.create(LangGraphOrchestratorService.prototype);
  Object.assign(orch, {
    trace, find: async () => structuredClone(paused),
    agents: { get: () => agent },
    approvalService: new RunApprovalService({ get: () => null }, { get: () => null }, { resolveCapability: () => null, validateInput: () => null }, trace, fullCfg),
    hookRegistry: { emit: async () => {} }, leaseService: approvalLease, schedulerService: fullScheduler,
    subscriptionService: { notifySubscribers: () => {} },
  });
  try {
    await assert.rejects(orch.decide('approval-audit', 'approval-1', true), err => err.status === 429);
    assert.equal(paused.status, 'waiting_approval'); assert.equal(paused.approval.id, 'approval-1');
    assert.equal(await fullStore.get('approval-audit:resume:approval-1'), null);
    await fullStore.cancel('queue-blocker');
    await orch.decide('approval-audit', 'approval-1', true);
    assert.ok(await fullStore.get('approval-audit:resume:approval-1'));
  } finally { fullScheduler.dispose(); approvalLease.dispose(); }
}
describe('Management and recovery security regressions', () => { it('rejects unauthorized writes, preserves approval retries, and stops expired workers', async function () { this.timeout(10000); await main(); }); });

describe('Persistent trigger ownership and bootstrap boundaries', () => {
  it('enforces tenant ownership in independent file stores and preserves committed data on failure', async () => {
    const { mkdtemp, rm } = require('node:fs/promises');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');
    const { FileTriggerStore } = require(`${root}/ai/trigger/trigger-store`);
    const dir = await mkdtemp(join(tmpdir(), 'trigger-ownership-'));
    const a = new FileTriggerStore(join(dir, 'state.json'));
    const b = new FileTriggerStore(join(dir, 'state.json'));
    try {
      await a.saveWebhookTrigger({ id: 'shared', agent: 'audit', scope: 'a', secret: 'original' }, undefined, { scope: 'a' });
      await assert.rejects(b.saveWebhookTrigger({ id: 'shared', agent: 'audit', scope: 'b' }, undefined, { scope: 'b' }), err => err.status === 403);
      await assert.rejects(b.deleteWebhookTrigger('shared', { scope: 'b' }), err => err.status === 403);
      assert.equal((await a.loadState()).webhooks[0].config.secret, 'original');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('limits bootstrap to direct loopback in local environments', async () => {
    const local = { get: () => undefined, isLocal: () => true };
    const access = new AccessControlService(local, new InMemoryAccessPolicyStore());
    const req = request('/api/ai/access/me');
    req.socket.remoteAddress = '127.0.0.1';
    assert.equal(await access.isLocalAdminBypassAllowed(req), true);
    req.headers['x-forwarded-for'] = '203.0.113.1';
    assert.equal(await access.isLocalAdminBypassAllowed(req), false);
    delete req.headers['x-forwarded-for'];
    const production = new AccessControlService({ ...local, isLocal: () => false }, new InMemoryAccessPolicyStore());
    assert.equal(await production.isLocalAdminBypassAllowed(req), false);
  });
});
