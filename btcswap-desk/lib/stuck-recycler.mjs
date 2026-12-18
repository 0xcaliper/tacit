// Reserve one confirmed, untracked note before signing. An uncertain send blocks the next one.
import { writer, dayOf } from './stuck-pricing.mjs';
import { bech32, hexToBytes } from '../../dapp/vendor/tacit-deps.min.js';

const defaults = { mode: 'off', reverseAddress: null, minNoteAmount: '500000000', maxPerTx: '10000000000',
  maxPerDay: '25000000000', maxReverseBalance: '50000000000', maxMinerFeeSats: 25000, cooldownSecs: 900 };
const op = (n) => n.txid + ':' + n.vout;

export function validateRecycleConfig(raw = {}) {
  const bad = () => { throw Object.assign(new Error('INVALID_RECYCLE_CONFIG'), { code: 'INVALID_RECYCLE_CONFIG' }); };
  if (!raw || Object.getPrototypeOf(raw) !== Object.prototype || Object.keys(raw).some((k) => !Object.hasOwn(defaults, k))) bad();
  const c = { ...defaults, ...raw };
  for (const k of ['minNoteAmount', 'maxPerTx', 'maxPerDay', 'maxReverseBalance']) {
    if (typeof c[k] !== 'string' || !/^[1-9]\d{0,29}$/.test(c[k])) bad();
    c[k] = BigInt(c[k]);
  }
  if (!['off', 'dry', 'on'].includes(c.mode) || c.minNoteAmount > c.maxPerTx || [c.cooldownSecs, c.maxMinerFeeSats].some((v) => !Number.isSafeInteger(v) || v <= 0)) bad();
  if (c.reverseAddress !== null) try {
    const { prefix, words } = bech32.decode(c.reverseAddress);
    if (!['bc', 'tb', 'bcrt'].includes(prefix) || words[0] !== 0 || bech32.fromWords(words.slice(1)).length !== 20) bad();
  } catch { bad(); }
  return c;
}

export function makeStuckRecycler({ store, cfg, intake, tracking, inventory, reverseInventory, sendToReverse, estimateFeeSats,
  isPaused, log = () => {}, alert = () => {}, now = () => Math.floor(Date.now() / 1000) }) {
  const write = writer(); let reverseBalance = null;
  async function read() {
    const day = dayOf(now()), s = await store.get('recycle') || { id: 'recycle', totalRecycled: '0', lastRecycleAt: 0, inFlight: {} };
    if (s.day !== day) Object.assign(s, { day, dailyRecycled: '0' });
    return s;
  }
  async function stats() {
    const s = await read();
    return { mode: cfg.mode, dailyRecycled: s.dailyRecycled, maxPerDay: String(cfg.maxPerDay), totalRecycled: s.totalRecycled,
      reverseBalance, maxReverseBalance: String(cfg.maxReverseBalance), inFlightCount: Object.keys(s.inFlight).length };
  }
  async function run() {
    const s = await read();
    // One outstanding transfer reserves the entire lane, even after an ambiguous broadcast.
    for (const [id, f] of Object.entries(s.inFlight)) {
      if (!f.txid || !await inventory.confirmed(id, f.txid)) return { skip: 'in_flight' };
      for (const k of ['dailyRecycled', 'totalRecycled']) s[k] = String(BigInt(s[k]) + BigInt(f.amount));
      delete s.inFlight[id];
      await store.put(s);
      inventory.forget?.(); reverseBalance = null;
      return { did: 'confirmed' };
    }
    if (cfg.mode === 'off') return { skip: 'off' };
    if (await isPaused()) return { skip: 'paused' };
    if (s.lastRecycleAt && now() - s.lastRecycleAt < cfg.cooldownSecs) return { skip: 'cooldown' };
    const room = cfg.maxPerDay - BigInt(s.dailyRecycled); if (room <= 0n) return { skip: 'daily_cap' };
    const notes = (await inventory.notes()).filter((n) => n.height > 0 && n.amount >= cfg.minNoteAmount && n.amount <= cfg.maxPerTx && n.amount <= room);
    if (!notes.length) return { skip: 'no_eligible_note' };
    const estFeeSats = await estimateFeeSats();
    if (!Number.isSafeInteger(estFeeSats) || estFeeSats < 0 || estFeeSats > cfg.maxMinerFeeSats) return { skip: 'miner_fee_cap' };
    const balance = (await reverseInventory.notes()).reduce((sum, n) => sum + BigInt(n.amount), 0n);
    reverseBalance = String(balance);
    if (balance >= cfg.maxReverseBalance) return { skip: 'reverse_balance_cap' };
    const tracked = await tracking(notes);
    for (const note of notes.sort((a, b) => a.amount > b.amount ? -1 : 1)) {
      const outpoint = op(note), amount = BigInt(note.amount);
      if (balance + amount > cfg.maxReverseBalance || tracked.get(outpoint) !== 'untracked') continue;
      if ((await intake.classifyNote(outpoint, { fresh: true }))?.status !== 'stuck') continue;
      if (cfg.mode === 'on') return await isPaused() ? { skip: 'paused' } : send(s, note, outpoint, amount);
      log({ level: 'info', msg: 'recycle dry run', amount: String(amount), estFeeSats });
      return { did: 'dry', plan: { amount, outpoint, estFeeSats } };
    }
    return { skip: 'no_eligible_note' };
  }
  async function send(s, note, outpoint, amount) {
    const flight = s.inFlight[outpoint] = { amount: String(amount) };
    s.lastRecycleAt = now(); await store.put(s);
    try {
      const txid = await sendToReverse(note, async ({ revealTxid, commitTxid, commitHex, revealHex }) => {
        Object.assign(flight, { txid: revealTxid, commitTxid, commitHex, revealHex });
        await store.put(s);
      });
      if (!flight.txid || flight.txid !== txid) throw Error('Unexpected recycle result');
      return { did: 'sent', txid, outpoint, amount };
    } catch (e) {
      alert({ level: 'alert', msg: 'Recycle halted. Reconcile the pending transfer before resuming.' });
      throw e;
    }
  }
  return { stats, step: () => write(run) };
}

// A confidential transfer needs the recipient public key, not just its address hash.
export function buildRecycleTransfer({ btc, tacit, asset, recipientPub, note, satsUtxos, feeRate, maxMinerFeeSats }) {
  const { prims, wallet } = btc, anchor = Buffer.concat([Buffer.from(note.txid, 'hex').reverse(), Buffer.alloc(4)]);
  anchor.writeUInt32LE(note.vout, 32);
  const input = { ...note, spk: prims.p2wpkhScript(wallet.pub), witnessSizes: [72, 33],
    sign: (tx, idx, prevouts) => prims.signP2wpkhInput(tx, idx, prevouts[idx].value) };
  const output = { amount: note.amount, script: prims.p2wpkhScript(recipientPub), blinding: tacit.deriveBlinding(wallet.priv, recipientPub, anchor, 0),
    keystream: tacit.deriveAmountKeystreamECDH(wallet.priv, recipientPub, anchor, 0) };
  const pair = btc.tx.transfer({ asset: hexToBytes(asset.replace(/^0x/, '')), inputs: [input], outputs: [output], satsUtxos, feeRate });
  // Include change too small to return in either transaction.
  const spent = pair.commitTx.inputs.reduce((s, i) => s + satsUtxos.find((u) => op(u) === op(i)).value, note.value);
  const returned = [...pair.commitTx.outputs.slice(1), ...pair.revealTx.outputs].reduce((s, o) => s + o.value, 0);
  if (spent - returned > maxMinerFeeSats) throw new Error('Recycle miner fee cap exceeded');
  return pair;
}
