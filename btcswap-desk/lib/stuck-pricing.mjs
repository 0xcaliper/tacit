// Price the inventory after the fill. Only accepted swaps tie up capacity. Each store has one writer.
import { randomBytes } from 'node:crypto';
import { MAX_NODES, parseOutpoint } from './stuck-intake.mjs';

const base = { long_history: 300, pool_exit: 500, other_unprovable: 700 };
const integer = (v, lo, hi = 10000) => Number.isSafeInteger(v) && v >= lo && v <= hi;
function fail(code, status = 422) { throw Object.assign(new Error(code), { code, status }); }
const units = (v) => (typeof v === 'bigint' || typeof v === 'string' || Number.isSafeInteger(v)) && /^\d{1,30}$/.test(v) ? BigInt(v) : fail('INVALID_AMOUNT', 400);
export function validateStuckConfig(raw = {}) {
  const defaults = {
    minDiscountBps: 300, maxDiscountBps: 2000, baseBps: base, steps: [[2500, 0], [5000, 150], [7500, 350], [9000, 700], [10000, 1200]],
    minAmount: 200000000n, maxAmount: 10000000000n, flatFee: 100000000n, dailyIntakeCap: 25000000000n, totalStuckCap: 100000000000n,
    maxSingleNoteCapacityBps: 2000, reserveTrackedBps: 1000, quoteTtlSecs: 120, paused: false, autoPauseOnRefund: true,
    maxHops: 255, maxNodesFetched: MAX_NODES, timeBudgetMs: 8000, c0Outpoints: [], recycle: undefined, rateLimits: { default: [60, 60], stuckQuote: [10, 60], offer: [6, 60] },
  };
  const c = { ...defaults, ...raw, baseBps: { ...base, ...raw.baseBps } };
  for (const k in defaults) if (typeof defaults[k] === 'bigint') c[k] = units(c[k]);
  const { minDiscountBps: lo, maxDiscountBps: hi, steps } = c;
  const limit = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => integer(n, 1, Number.MAX_SAFE_INTEGER));
  if (Object.keys(raw).some((k) => !Object.hasOwn(defaults, k)) || !Object.keys(defaults.rateLimits).every((k) => limit(c.rateLimits?.[k])) ||
      !integer(c.maxHops, 1, 255) || !integer(c.maxNodesFetched, 1, 4096) || !integer(c.timeBudgetMs, 1, 2147483647) ||
      !integer(lo, 1, 9999) || !integer(hi, lo, 9999) || c.minAmount > c.maxAmount || c.minAmount * BigInt(10000 - hi) / 10000n <= c.flatFee ||
      !c.totalStuckCap || !integer(c.maxSingleNoteCapacityBps, 1) || !integer(c.reserveTrackedBps, 0, 9999) || !integer(c.quoteTtlSecs, 1, 86400) ||
      typeof c.paused !== 'boolean' || typeof c.autoPauseOnRefund !== 'boolean' || !Object.keys(c.baseBps).every((k) => Object.hasOwn(base, k) && integer(c.baseBps[k], 0)) ||
      !Array.isArray(steps) || steps.at(-1)?.[0] !== 10000 || steps.some((p, i) => !Array.isArray(p) || p.length !== 2 ||
        !integer(p[0], i ? steps[i - 1][0] + 1 : 1) || !integer(p[1], i ? steps[i - 1][1] : 0))) fail('INVALID_STUCK_CONFIG');
  return c;
}

export function quoteStuckNote({ outpoint, amount, classification: { status, stuckClass }, state: s, cfg: c, now }) {
  if (c.paused || s.paused || s.pauseReason) fail('DESK_PAUSED', 503);
  if (status === 'clean') fail('CLEAN_NOTE_USE_NORMAL_FLOW');
  if (status !== 'stuck' || !Object.hasOwn(base, stuckClass)) fail('UNKNOWN_LINEAGE');
  parseOutpoint(outpoint);
  const a = units(amount), committed = a + units(s.pending ?? 0), post = units(s.stuckInventory) + committed;
  if (a < c.minAmount || a > c.maxAmount) fail('AMOUNT_OUT_OF_RANGE');
  if (post > c.totalStuckCap) fail('TOTAL_STUCK_CAP');
  if (units(s.dailyIntake) + committed > c.dailyIntakeCap) fail('DAILY_INTAKE_CAP');
  const [, extra] = c.steps.find(([end]) => post * 10000n <= BigInt(end) * c.totalStuckCap);
  const discountBps = Math.min(c.maxDiscountBps, Math.max(c.minDiscountBps, c.baseBps[stuckClass] + extra));
  const out = a * BigInt(10000 - discountBps) / 10000n - c.flatFee;
  const usable = units(s.trackedInventory) * BigInt(10000 - c.reserveTrackedBps) / 10000n;
  if (out + units(s.reservedOut ?? 0) > usable) fail('TRACKED_RESERVE');
  if (a * 10000n > (usable < c.totalStuckCap ? usable : c.totalStuckCap) * BigInt(c.maxSingleNoteCapacityBps)) fail('EXCEEDS_SINGLE_NOTE_CAP');
  const id = randomBytes(16).toString('hex'), expiresAt = now() + c.quoteTtlSecs;
  return { id, quoteId: id, stuck: true, outpoint, status, stuckClass, amount: String(a), value: String(a), out: String(out),
    flatFee: String(c.flatFee), discountBps, nonce: randomBytes(16).toString('hex'), expiresAt, validUntil: expiresAt, consumed: false };
}

export function writer() { let tail = Promise.resolve(); return (fn) => (tail = tail.catch(() => {}).then(fn)); }
export function makeQuoteLedger({ store, now }) {
  const write = writer();
  let pending;
  async function check(id, { nonce, outpoint, swapId, pending: rec }, consume = false) {
    const q = typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && await store.get(id);
    if (!q) fail('UNKNOWN_QUOTE', 409);
    if (q.nonce !== nonce) fail('NONCE_MISMATCH', 409);
    if ((consume && !swapId) || ((consume || outpoint != null) && outpoint !== q.outpoint)) fail('OUTPOINT_MISMATCH', 409);
    if (q.consumed && q.swapId !== swapId) fail('QUOTE_ALREADY_USED', 409);
    if (!q.consumed && now() > q.expiresAt) fail('QUOTE_EXPIRED', 409);
    if (consume && !q.consumed) {
      Object.assign(q, { consumed: true, swapId });
      if (rec) q.pending = rec;
      try { await store.put(q); } catch (e) { pending = null; throw e; }
      if (rec) pending?.push(q);
    }
    return q;
  }
  return {
    price: quoteStuckNote, check: (id, args) => check(id, args),
    issue: (q) => write(async () => { if (await store.get(q.id)) fail('QUOTE_ALREADY_USED', 409); await store.put(q); return q; }),
    consume: (id, args) => write(() => check(id, args, true)),
    replay: (save) => write(async () => {
      pending ??= (await store.list()).filter((q) => q.pending);
      while (pending.length) {
        const q = pending.at(-1);
        await save(q.pending, q);
        await store.put({ ...q, pending: undefined });
        pending.pop();
      }
    }),
    pruneExpired: () => write(async () => { for (const q of await store.list()) if (!q.consumed && now() > q.expiresAt) await store.del(q.id); }),
  };
}

export const dayOf = (at) => new Date(at * 1000).toISOString().slice(0, 10);
export function makeIntakeLedger({ store, now }) {
  const write = writer(), update = (fn) => write(async () => {
    const r = await store.get('intake') || { id: 'intake', stuckInventory: '0', reservations: {}, recentFills: [], pauseReason: null };
    const day = dayOf(now()); if (r.day !== day) Object.assign(r, { day, dailyIntake: '0' });
    if (!fn) return { day, dailyIntake: units(r.dailyIntake), stuckInventory: units(r.stuckInventory), pauseReason: r.pauseReason,
      recentFills: r.recentFills, pending: Object.values(r.reservations).reduce((s, p) => s + units(p.amount), 0n) };
    const result = fn(r); await store.put(r); return result;
  });
  return {
    state: () => update(), clearPause: () => update((r) => { r.pauseReason = null; }),
    reserve: (id, { stuckClass, amount, out, discountBps }) => update((r) => {
      const fill = { stuckClass, amount, out, discountBps };
      if (Object.hasOwn(r.reservations, id) && Object.keys(fill).some((k) => r.reservations[id][k] !== fill[k])) fail('QUOTE_ALREADY_USED', 409);
      r.reservations[id] = fill;
    }),
    settle: (id, phase, at = now(), { autoPause = true } = {}) => update((r) => {
      const fill = r.reservations[id];
      if (!fill || !['done', 'aborted', 'refunded', 'lost'].includes(phase)) return false;
      delete r.reservations[id];
      if (phase === 'done') {
        r.stuckInventory = String(units(r.stuckInventory) + units(fill.amount));
        if (dayOf(at) === r.day) r.dailyIntake = String(units(r.dailyIntake) + units(fill.amount));
        r.recentFills = [...r.recentFills, { at, ...fill }].slice(-25);
      } else if (autoPause && phase !== 'aborted') { r.pauseReason = 'swap_' + phase; return true; }
      return false;
    }),
  };
}
