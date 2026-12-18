// No DOM. All TAC amounts are base units on both sides.
const clock = () => Math.floor(Date.now() / 1000);

// Check every displayed term again before building a lock. Only a note in this wallet can be used.
export function checkStuckQuote(q, outpoint, amount, asset, now = clock()) {
  if (q?.stuck !== true || q.consumed !== false || q.status !== 'stuck' || !['pool_exit', 'long_history', 'other_unprovable'].includes(q.stuckClass) ||
      !/^(02|03)[a-f0-9]{64}$/.test(q.deskPub) || q.validUntil !== q.expiresAt || typeof q.flatFee !== 'string' || typeof q.out !== 'string' ||
      q.csvHolder !== 288 || !/^[0-9a-f]{32}$/.test(q.nonce) ||
      !/^[0-9a-f]{32}$/.test(q.id) || q.id !== q.quoteId || q.outpoint !== outpoint || q.asset !== asset.replace(/^0x/, '') ||
      q.amount !== String(amount) || q.value !== q.amount || !Number.isSafeInteger(q.expiresAt) || q.expiresAt <= now ||
      !Number.isInteger(q.discountBps) || q.discountBps <= 0 || q.discountBps >= 10000 ||
      !/^\d{1,30}$/.test(q.flatFee) || !/^\d{1,30}$/.test(q.out) || BigInt(q.out) <= 0n ||
      BigInt(q.out) !== BigInt(amount) * BigInt(10000 - q.discountBps) / 10000n - BigInt(q.flatFee)) throw new Error('Invalid or expired desk quote.');
}

const key = (n) => n.txid + ':' + n.vout;
const expiry = (r) => Math.min(r.expiresAt ?? Infinity, r.quote?.quote?.validUntil ?? r.quote?.validUntil ?? Infinity,
  ...(r.offer?.legs || []).map((l) => l.quote.validUntil));
const safe = ({ provider, quote: q }) => provider.terms.anyTac === true && !q.highTake && !q.takeAbove && !q.takeUnjudged && !q.aboveTerms;

export function rankExitRoutes({ amount, candidates, minEthOut = 0n, maxHaircutBps = null, now = clock }) {
  const a = BigInt(amount), floor = BigInt(minEthOut), valid = [], eligible = [], rejected = [], at = now();
  if (a <= 0n || floor < 0n || (maxHaircutBps != null && (!Number.isInteger(maxHaircutBps) || maxHaircutBps < 0 || maxHaircutBps > 10000))) throw new Error('Invalid amount or floor.');
  for (const c of candidates) {
    try {
      const net = BigInt(c.netEthOut), expiresAt = expiry(c);
      if (!['fast_single', 'fast_sweep', 'desk_autoburn'].includes(c.kind) || !['string', 'bigint'].includes(typeof c.netEthOut) ||
          net <= 0n || !(expiresAt > at) || !Number.isFinite(c.etaSecs) || c.etaSecs < 0) { rejected.push(c); continue; }
      valid.push({ ...c, netEthOut: net, expiresAt, haircutBps: net < a ? Number(((a - net) * 10000n + a - 1n) / a) : 0 });
    } catch { rejected.push(c); }
  }
  valid.sort((x, y) => x.netEthOut === y.netEthOut ? x.etaSecs - y.etaSecs : x.netEthOut > y.netEthOut ? -1 : 1);
  for (const c of valid) (c.netEthOut >= floor && (maxHaircutBps == null || c.haircutBps <= maxHaircutBps) ? eligible : rejected).push(c);
  return { ok: !!eligible.length, ...(!eligible.length && { code: 'NO_ROUTE_ABOVE_FLOOR' }), best: eligible[0] || null, eligible, rejected, bestOverall: valid[0] || null };
}

// A native split needs distinct notes. Never let the planner silently substitute another wallet input.
function fits(offer, keys, amount) {
  const left = new Set(keys);
  return offer.ok && !offer.cost?.short && !offer.high?.take && BigInt(offer.amount) === amount &&
    offer.legs.length > 1 && offer.legs.every((l) => safe(l) && l.notes.length && l.notes.every((n) => left.delete(key(n)))) &&
    !left.size && offer.legs.reduce((s, l) => s + BigInt(l.quote.btcValue), 0n) === amount &&
    offer.legs.reduce((s, l) => s + BigInt(l.quote.evmAmount), 0n) === BigInt(offer.receive);
}
export async function quoteBestExit({ outpoint, outpoints = [outpoint], amount, asset, fast, desks = [], now = clock, ...floor }) {
  const a = BigInt(amount), candidates = [], errors = [];
  const guard = async (fn) => { try { await fn(); } catch (e) { errors.push(e); } };
  const askFast = guard(async () => {
    const f = await fast; if (!f) return;
    const ps = (await f.providers()).filter(({ terms: t }) => t?.anyTac === true && t.available > 0n);
    const whole = ps.filter(({ terms: t }) => t.available >= a && !(t.minAmount > a || t.maxAmount < a));
    await Promise.all([whole.length && guard(async () => {
      const { quotes, failed = [] } = await f.quoteAll(whole, a);
      for (const x of failed) errors.push(x.error);
      for (const x of quotes) if (safe(x) && BigInt(x.quote.btcValue) === a && x.quote.btcAsset === asset.replace(/^0x/, ''))
        candidates.push({ kind: 'fast_single', label: 'Fast Bridge LP', quote: x, netEthOut: x.quote.evmAmount, btcFeeSats: x.quote.takeSats, etaSecs: 900 });
    }), ps.length > 1 && outpoints.length > 1 && guard(async () => {
      const offer = await f.sweepOffer(ps, a, { only: new Set(outpoints) });
      if (fits(offer, outpoints, a)) candidates.push({ kind: 'fast_sweep', label: 'Fast Bridge split', offer, netEthOut: offer.receive, btcFeeSats: offer.cost?.total, etaSecs: 1200 });
    })]);
  });
  await Promise.all([askFast, ...desks.map((desk) => guard(async () => {
    const { quote, classification } = await desk.stuckQuote(outpoint, a);
    checkStuckQuote(quote, outpoint, a, asset, now());
    if (classification && (classification.status !== quote.status || classification.stuckClass !== quote.stuckClass)) throw Error('Desk classification changed.');
    candidates.push({ kind: 'desk_autoburn', label: 'Desk + burn', deskUrl: desk.deskUrl, classification, quote, netEthOut: quote.out, etaSecs: 3600 });
  }))]);
  const route = rankExitRoutes({ ...floor, amount: a, candidates, now });
  return { ...route, errors, outpoint, outpoints: route.best?.kind === 'fast_sweep' ? outpoints : [outpoint], amount: a };
}

// Consent lives in the swap record, written before broadcast. Hand the exact claim to the wallet's durable burn queue once.
export async function drainAutoBurnQueue(store, enqueue) {
  for (const r of await store.list()) {
    const n = r.note;
    if (r.autoBurn !== true || !r.stuckNonce || r.phase !== 'done' || !n || n.txid !== r.claim?.txid || n.vout !== 0 || String(n.amount) !== r.out) continue;
    if (await enqueue(n)) await store.put({ ...r, autoBurn: false });
  }
}

export async function executeBestExit({ route, note, notes = [note], fast, deskFor, autoBurn = false }) {
  const r = route?.best;
  if (!r || !route.ok || !(expiry(r) > clock()) || notes.map(key).join() !== route.outpoints.join() ||
      key(notes[0]) !== route.outpoint || notes.reduce((s, n) => s + BigInt(n.amount), 0n) !== route.amount) throw Error('No usable quote. Check routes again.');
  const payout = r.offer?.receive ?? r.quote?.quote?.evmAmount ?? r.quote?.out;
  if (BigInt(payout) !== r.netEthOut) throw Error('Quote changed.');
  if (r.kind === 'fast_single' && safe(r.quote)) return fast.start({ quotes: [r.quote], only: [notes[0]] });
  if (r.kind === 'fast_sweep' && fits(r.offer, route.outpoints, route.amount)) return fast.startSweep(r.offer);
  if (r.kind !== 'desk_autoburn') throw new Error('Unknown route.');
  return deskFor(r.deskUrl).stuckAccept(notes[0], r.quote, autoBurn === true);
}
