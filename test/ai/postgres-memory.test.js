const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const {
  PostgresLongTermMemoryStore,
  PostgresMemoryStore,
  computePgAdvisoryLockKeys,
  resolveLongTermMemoryStore,
} = require('../../dist/nest-public');
const { resolveMemoryStore } = require('../../dist/ai/store/internal/load-store-config');

/**
 * 内存仿真 PostgreSQL Knex 连接（精准模拟 ON CONFLICT DO UPDATE、JSONB 对象返回与事务级咨询锁 pg_try_advisory_xact_lock）
 */
function createFakePostgresKnex(dialect = 'postgresql') {
  const tables = {
    flico_ai_memory: new Map(),
    flico_ai_user_memory_profiles: new Map(),
  };
  const activeAdvisoryLocks = new Set();
  const executedSql = [];

  function makeBuilder(tableName) {
    const conditions = {};
    let orderSpec = null;
    let offsetVal = 0;
    let limitVal = Infinity;

    const filterRows = () => {
      const store = tables[tableName] ?? new Map();
      let list = [...store.values()].filter(row =>
        Object.entries(conditions).every(([k, v]) => row[k] === v),
      );
      if (orderSpec) {
        const [col, dir] = orderSpec;
        list.sort((a, b) => (dir === 'desc' ? Number(b[col]) - Number(a[col]) : Number(a[col]) - Number(b[col])));
      }
      return list;
    };

    const builder = {
      where(colOrObj, val) {
        if (typeof colOrObj === 'object' && colOrObj !== null) {
          Object.assign(conditions, colOrObj);
        } else {
          conditions[colOrObj] = val;
        }
        return builder;
      },
      andWhere(colOrObj, val) {
        return builder.where(colOrObj, val);
      },
      orderBy(col, dir = 'asc') {
        orderSpec = [col, dir.toLowerCase()];
        return builder;
      },
      offset(n) {
        offsetVal = n;
        return builder;
      },
      limit(n) {
        limitVal = n;
        return builder;
      },
      async first() {
        return filterRows()[0] ?? undefined;
      },
      async select() {
        return filterRows().slice(offsetVal, offsetVal + limitVal);
      },
      async del() {
        const store = tables[tableName] ?? new Map();
        let removed = 0;
        for (const [k, row] of store.entries()) {
          if (Object.entries(conditions).every(([ck, cv]) => row[ck] === cv)) {
            store.delete(k);
            removed++;
          }
        }
        return removed;
      },
      then(resolve, reject) {
        return builder.select().then(resolve, reject);
      },
    };
    return builder;
  }

  function db(tableName) {
    return makeBuilder(tableName);
  }

  db.client = { dialect, driverName: dialect === 'mysql2' ? 'mysql2' : 'pg' };
  db.executedSql = executedSql;

  db.raw = async (sql, bindings = []) => {
    executedSql.push({ sql, bindings });
    if (sql.includes('INSERT INTO ?? (namespace_key, thread_key, thread_id, updated_at, payload)')) {
      const [table, nsKey, threadKey, threadId, updatedAt, payloadJson] = bindings;
      tables[table].set(`${nsKey}:${threadKey}`, {
        namespace_key: nsKey,
        thread_key: threadKey,
        thread_id: threadId,
        updated_at: updatedAt,
        // 模拟 PostgreSQL pg 驱动返回已解析的 JSONB 对象
        payload: JSON.parse(payloadJson),
      });
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('INSERT INTO ?? (namespace, profile_key, scope, user_id, payload_json, updated_at)')) {
      const [table, namespace, profileKey, scope, userId, payloadJson, updatedAt] = bindings;
      tables[table].set(`${namespace}:${profileKey}`, {
        namespace,
        profile_key: profileKey,
        scope,
        user_id: userId,
        payload_json: JSON.parse(payloadJson),
        updated_at: updatedAt,
      });
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected raw SQL: ${sql}`);
  };

  db.transaction = async (handler) => {
    const heldByTx = [];
    const trx = Object.assign(tableName => makeBuilder(tableName), {
      client: db.client,
      async raw(sql, bindings = []) {
        executedSql.push({ sql, bindings });
        if (sql.includes('pg_try_advisory_xact_lock')) {
          const lockId = `${bindings[0]}:${bindings[1]}`;
          if (activeAdvisoryLocks.has(lockId)) {
            return { rows: [{ acquired: false }] };
          }
          activeAdvisoryLocks.add(lockId);
          heldByTx.push(lockId);
          return { rows: [{ acquired: true }] };
        }
        return db.raw(sql, bindings);
      },
    });
    try {
      return await handler(trx);
    } finally {
      // 模拟 PostgreSQL 事务结束自动释放所有事务级咨询锁
      for (const lockId of heldByTx) {
        activeAdvisoryLocks.delete(lockId);
      }
    }
  };

  return db;
}

function fakeConfig(values) {
  return {
    get(key) {
      return key.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), values);
    },
  };
}

describe('PostgreSQL 记忆系统存储驱动（短期会话 + 长期画像）', () => {
  it('PostgresMemoryStore 支持 JSONB 原子 upsert、加载、按 scope/agent 分页列表与删除', async () => {
    const pg = createFakePostgresKnex('postgresql');
    const store = new PostgresMemoryStore(pg, 'prod-ns');

    await store.save({
      threadId: 'th-1',
      publicThreadId: 'th-1',
      scope: 'team-a',
      agent: 'assistant',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      updatedAt: 1000,
    });
    await store.save({
      threadId: 'th-2',
      publicThreadId: 'th-2',
      scope: 'team-a',
      agent: 'ops',
      messages: [{ role: 'user', content: 'status' }],
      updatedAt: 2000,
    });
    await store.save({
      threadId: 'th-3',
      publicThreadId: 'th-3',
      scope: 'team-b',
      agent: 'assistant',
      messages: [{ role: 'user', content: 'other' }],
      updatedAt: 3000,
    });

    // 验证生成标准 PostgreSQL ON CONFLICT + ::jsonb SQL
    assert.ok(pg.executedSql.some(q => q.sql.includes('ON CONFLICT (namespace_key, thread_key)') && q.sql.includes('::jsonb')));

    // 覆盖更新 th-1
    await store.save({
      threadId: 'th-1',
      publicThreadId: 'th-1',
      scope: 'team-a',
      agent: 'assistant',
      summary: 'updated summary',
      messages: [{ role: 'user', content: 'hi again' }],
      updatedAt: 2500,
    });

    const loaded = await store.load('th-1');
    assert.equal(loaded.summary, 'updated summary');
    assert.equal(loaded.messages[0].content, 'hi again');

    // 按 scope 排序分页过滤
    const teamA = await store.list({ scope: 'team-a', offset: 0, limit: 10 });
    assert.deepEqual(teamA.map(t => t.threadId), ['th-1', 'th-2']);

    const onlyAssistant = await store.list({ scope: 'team-a', agents: ['assistant'], offset: 0, limit: 10 });
    assert.deepEqual(onlyAssistant.map(t => t.threadId), ['th-1']);

    await store.delete('th-1');
    assert.equal(await store.load('th-1'), null);
  });

  it('PostgresMemoryStore.runTurn 使用 pg_try_advisory_xact_lock 严格串行并发轮次并支持锁超时', async () => {
    const pg = createFakePostgresKnex('postgresql');
    const store = new PostgresMemoryStore(pg, 'ns1', { lockTimeoutMs: 250, pollIntervalMs: 10 });

    const [k1, k2] = computePgAdvisoryLockKeys('ns1', 'thread-x');
    assert.ok(Number.isInteger(k1) && k1 >= -2147483648 && k1 <= 2147483647);
    assert.ok(Number.isInteger(k2) && k2 >= -2147483648 && k2 <= 2147483647);

    const events = [];
    await Promise.all([
      store.runTurn('thread-x', async () => {
        events.push('t1-start');
        await delay(50);
        events.push('t1-end');
      }),
      store.runTurn('thread-x', async () => {
        events.push('t2-start');
        await delay(20);
        events.push('t2-end');
      }),
    ]);
    assert.deepEqual(events, ['t1-start', 't1-end', 't2-start', 't2-end']);

    // 锁超时场景
    const shortLockStore = new PostgresMemoryStore(pg, 'ns1', { lockTimeoutMs: 35, pollIntervalMs: 10 });
    const holder = shortLockStore.runTurn('thread-timeout', () => delay(120));
    await delay(10);
    await assert.rejects(
      () => shortLockStore.runTurn('thread-timeout', async () => 'never'),
      /Timed out waiting for PostgreSQL thread lock/,
    );
    await holder;
  });

  it('PostgresLongTermMemoryStore 支持跨会话 User Profile 的 JSONB upsert、读取、按 scope 列举与删除', async () => {
    const pg = createFakePostgresKnex('postgresql');
    const store = new PostgresLongTermMemoryStore(pg, 'prod');

    await store.save({
      key: 'user-profile-a',
      scope: 'team-1',
      userId: 'alice',
      facts: [{ id: 'f1', category: 'preference', content: '偏好 PostgreSQL', keywords: ['postgresql'], confidence: 0.9, createdAt: 1, updatedAt: 10 }],
      createdAt: 1,
      updatedAt: 10,
    });
    await store.save({
      key: 'user-profile-b',
      scope: 'team-2',
      userId: 'bob',
      facts: [{ id: 'f2', category: 'profile', content: 'SRE 工程师', keywords: ['sre'], confidence: 0.85, createdAt: 2, updatedAt: 20 }],
      createdAt: 2,
      updatedAt: 20,
    });

    assert.ok(pg.executedSql.some(q => q.sql.includes('ON CONFLICT (namespace, profile_key)') && q.sql.includes('::jsonb')));

    const alice = await store.load('user-profile-a');
    assert.equal(alice.userId, 'alice');
    assert.equal(alice.facts[0].content, '偏好 PostgreSQL');

    const team1List = await store.list({ scope: 'team-1' });
    assert.equal(team1List.length, 1);
    assert.equal(team1List[0].userId, 'alice');

    await store.delete('user-profile-a');
    assert.equal(await store.load('user-profile-a'), null);
  });

  it('resolveMemoryStore 与 resolveLongTermMemoryStore 支持 postgres / pgsql 别名、连接校验与独立 connection 注入', async () => {
    const pg = createFakePostgresKnex('postgresql');
    const mysql = createFakePostgresKnex('mysql2');

    // 支持 driver: 'pgsql' 别名
    const shortStore = await resolveMemoryStore(
      fakeConfig({ ai: { store: { memory: { driver: 'pgsql', namespace: 'demo' } } } }),
      pg,
    );
    assert.ok(shortStore instanceof PostgresMemoryStore);

    // 传入非 PG 连接时清晰报错
    await assert.rejects(
      () => resolveMemoryStore(fakeConfig({ ai: { store: { memory: { driver: 'postgres' } } } }), mysql),
      /requires a PostgreSQL connection/,
    );

    // 业务主库是 MySQL 时，通过 store.connection 注入独立 PG 连接
    const longStore = await resolveLongTermMemoryStore(
      fakeConfig({
        ai: {
          memory: {
            longTerm: {
              enabled: true,
              store: { driver: 'pgsql', namespace: 'demo', connection: pg },
            },
          },
        },
      }),
      mysql,
    );
    assert.ok(longStore instanceof PostgresLongTermMemoryStore);
  });
});
