const assert = require('node:assert/strict');

// Models one Redis command/EVAL as an indivisible operation. Faults may happen
// before or after the commit (lost reply), never between Lua script statements.
function createAtomicRedis() {
  const values = new Map();
  const expiries = new Map();
  const read = key => {
    if ((expiries.get(key) ?? Infinity) <= Date.now()) { values.delete(key); expiries.delete(key); }
    return values.get(key) ?? null;
  };
  const client = {
    values, failEvalBefore: false, failEvalAfter: false,
    async get(key) { return read(key); },
    async set(key, value, ...args) {
      if (args.includes('NX') && read(key) !== null) return null;
      values.set(key, String(value));
      const px = args.indexOf('PX');
      if (px >= 0) expiries.set(key, Date.now() + Number(args[px + 1]));
      return 'OK';
    },
    async del(...keys) { return keys.reduce((n, key) => n + (values.delete(key) ? 1 : 0), 0); },
    async incr(key) { return client.incrby(key, 1); },
    async incrby(key, amount) {
      const next = Number(read(key) ?? 0) + Number(amount); values.set(key, String(next)); return next;
    },
    async incrbyfloat(key, amount) { return String(await client.incrby(key, amount)); },
    async expire(key, seconds) { expiries.set(key, Date.now() + seconds * 1000); return 1; },
    async eval(script, count, ...params) {
      if (client.failEvalBefore) { client.failEvalBefore = false; throw new Error('Redis unavailable before commit'); }
      const keys = params.slice(0, count), args = params.slice(count);
      let result;
      if (script.includes('flico:access-policy-cas')) {
        if ((read(keys[0]) ?? '') !== args[0]) return 0;
        values.set(keys[0], args[1]); result = 1;
      } else if (script.includes('flico:quota-settle')) {
        assert.equal(count, 7);
        const num = key => Number(read(key) ?? 0);
        const state = { tokens: num(keys[1]), cost: num(keys[2]), requests: num(keys[3]), reservedTokens: num(keys[4]), reservedCost: num(keys[5]) };
        const [id, rt, rc, tokens, cost] = args;
        if (!id || read(keys[6]) !== '1') {
          const active = JSON.parse(read(keys[0]) ?? '{}');
          const release = id ? (active[id] ?? { tokens: 0, cost: 0 }) : { tokens: Number(rt), cost: Number(rc) };
          delete active[id];
          state.tokens += Number(tokens); state.cost = Number((state.cost + Number(cost)).toFixed(6));
          state.reservedTokens = Math.max(0, state.reservedTokens - release.tokens);
          state.reservedCost = Math.max(0, state.reservedCost - release.cost);
          for (const [key, val] of [[keys[0], JSON.stringify(active)], [keys[1], state.tokens], [keys[2], state.cost], [keys[4], state.reservedTokens], [keys[5], state.reservedCost]]) values.set(key, String(val));
          if (id) values.set(keys[6], '1');
        }
        result = JSON.stringify(state);
      } else {
        throw new Error('Unexpected Redis script');
      }
      if (client.failEvalAfter) { client.failEvalAfter = false; throw new Error('Redis reply lost after commit'); }
      return result;
    },
  };
  return client;
}
module.exports = { createAtomicRedis };
