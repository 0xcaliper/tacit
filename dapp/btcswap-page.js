// The Bitcoin-to-Bitcoin swap desk for a page that holds a Tacit key (dapp/btcswap*.js): the desk's terms, a swap of a note the
// bridge's proof does not follow for TAC it does, and the key's swaps, advanced while the page is open. No DOM.
//
//   const s = openBtcSwap({ T, withKey, ux, priv, pubHex, desk })
//   -> { info(), quote(amount), start(note, quote), records(), run(), say(rec) }
//
//   T  tacit.js with the key's wallet open     withKey(fn)  a call under that key     ux  the pool module     desk  the desk's URL

import { checkStuckQuote, drainAutoBurnQueue } from '/stuck-bridge-router.js?cb=35a620be';
import { makeBtcWallet } from '/bitcoin-taproot-wallet.js';
import { makeAdaptorBtcTx, tacitKit } from '/adaptor-btc-tx.js';
import { makeEsploraBtcChain } from '/fastbridge-btc.js?cb=48dbdc90';
import { makeLocalStore } from '/fastbridge-client.js?cb=50dcff07';
import { esploraBtcRoute } from '/esplora-route.js';
import { makeBtcSwapHolder, holderDone } from '/btcswap-holder.js?cb=691b3282';
import { deskClient } from '/btcswap-desk.js?cb=1225511d';
import { secp, sha256, keccak_256, hmac, hexToBytes } from '/vendor/tacit-deps.min.js';

// The desk's URL. None is running yet, so the page offers no swap and asks nothing until this is set.
export const DESK = null;
export const DESK_KEY = 'tacit-btcswap-desk-v1';
export function resolveDeskUrl({ override, search, storage } = {}) {
  try {
    const raw = override ?? new URLSearchParams(search).get('desk') ?? storage?.getItem(DESK_KEY) ?? DESK;
    if (typeof raw !== 'string' || /[?#\\\s]/.test(raw) || !/^https?:\/\//i.test(raw)) return null;
    const u = new URL(raw);
    if (u.username || u.password || u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname)) return null;
    return u.href.replace(/\/+$/, '');
  } catch { return null; }
}

export { checkStuckQuote, quoteBestExit, executeBestExit } from '/stuck-bridge-router.js?cb=35a620be';
export function canSwapNote(n) {
  return !!n?.confirmed && !n.stealth && !n.stealthTweakedSk && n.form !== 'private' && n.form !== 'old' &&
    n.blinding != null && n.reason !== 'already bridging';
}

// A wallet can have swaps at several desks. Serialize signing and pin each record to its original desk.
let tail = Promise.resolve();
const serial = (fn) => (tail = tail.catch(() => {}).then(fn));

const EXPLORERS = ['https://mempool.space/api', 'https://tacit-node-gw.onrender.com/btc/api', 'https://blockstream.info/api', 'https://mempool.bitaroo.net/api', 'https://mempool.ninja/api', 'https://btcscan.org/api', 'https://mempool.emzy.de/api'];
const enc = new TextEncoder();
const offline = () => { throw Error('Original desk unavailable.'); };
const offlineDesk = { offer: offline, stuckAccept: offline, status: offline, nonce: offline, sign: offline };

export function openBtcSwap({ T, withKey, ux, priv, pubHex, desk = DESK, asset, active = () => true, fetchImpl = (...a) => fetch(...a), bases = EXPLORERS, hrp = 'bc' }) {
  const { prims } = makeBtcWallet({ priv, hrp, fetchUtxos: async () => [], broadcastTx: async () => { throw new Error('not used'); }, fetchFeeRate: async () => 1 });
  if (prims.wallet.address() !== T.wallet.address()) throw new Error('The Bitcoin address of this key is not the one the wallet reads. Nothing was done.');
  const btc = makeEsploraBtcChain({
    bases, prims, builder: makeAdaptorBtcTx({ prims, kit: tacitKit(T) }), fetchImpl, route: hrp === 'bc' ? esploraBtcRoute : null,
    tacit: T, pool: ux.pool, ethGetStorageAt: (to, slot, tag) => ux.rpc('eth_getStorageAt', [to, slot, tag]), poolAddress: ux.cfg.pool, binding: ux.chainBindingHex(), keccak256: keccak_256, secp,
  });
  const deskUrl = resolveDeskUrl({ override: desk }), api = deskUrl && deskClient({ base: deskUrl, fetchImpl });
  const store = makeLocalStore(`tacit-btcswap-v1:mainnet:${pubHex}:`);
  const holderFor = (url) => makeBtcSwapHolder({
    seed: hmac(sha256, priv, enc.encode('tacit-btcswap-holder-seed')), now: () => Math.floor(Date.now() / 1000), store, btc,
    desk: !url ? offlineDesk : url === deskUrl ? api : deskClient({ base: url, fetchImpl }), deskUrl: url,
    canLock: (n) => active() && !T.bridgeUx().isReserved(n.txid, n.vout),
    policy: { csvBlocks: 288 }, tracking: (notes) => withKey((t) => t.bridgeUx().noteTracking(notes)),
  });
  const lock = (note, quote, autoBurn) => serial(async () => {
    if (!deskUrl) throw new Error('Set a desk URL first.');
    const holder = holderFor(deskUrl);
    if (quote.stuck || autoBurn !== undefined) {
      checkStuckQuote(quote, note.txid + ':' + note.vout, note.amount, asset);
      if (!canSwapNote(note)) throw new Error('Select a confirmed, unreserved wallet note.');
    }
    const rec = await holder.start({ asset: hexToBytes(quote.asset), amount: BigInt(quote.value), notes: [note], quote, autoBurn });
    const sent = await holder.step(rec);
    if (sent.phase === 'cancelled') throw new Error('Wallet or quote changed. No lock sent.');
    return quote.stuck && sent.phase === 'broadcast' ? holder.step(sent) : sent;
  });
  const run = (enqueue) => serial(async () => {
    let info;
    for (const r of await store.list()) if (!holderDone(r) && active()) {
      let url = r.deskUrl && resolveDeskUrl({ override: r.deskUrl });
      if (!r.deskUrl && r.v === 1 && api && !['refund-wait', 'claimed'].includes(r.phase)) {
        info ??= await api.info().catch(() => null) || {};
        if (info.deskPub && info.deskPub === r.deskPub && info.asset && info.asset === r.asset) url = deskUrl;
      }
      // A legacy lock can mature without a desk. Never send a new lock to an unknown one.
      if (active() && (url || r.phase !== 'built')) await holderFor(url).step(r).catch(() => {});
    }
    if (enqueue && active()) await drainAutoBurnQueue(store, enqueue);
  });
  return {
    address: prims.wallet.address(),
    deskUrl, start: lock, info: api?.info, quote: api?.quote, stuckStats: api?.stuckStats,
    stuckQuote: (outpoint, amount) => api.stuckQuote({ outpoint, amount }),
    stuckAccept: (note, q, autoBurn = false) => lock(note, q, autoBurn),
    records: () => store.list(),
    run,
  };
}

// One line for a swap, as the Bridge tab lists it.
export function sayBtcSwap(rec) {
  switch (rec.phase) {
    case 'built': case 'broadcast': return 'Locked for the swap desk. Waiting for Bitcoin to confirm it.';
    case 'offered': return rec.waiting ? 'The desk has locked TAC for you. Waiting for it to confirm.' : 'Waiting for the desk to lock TAC for you.';
    case 'claiming': return 'Taking the desk’s TAC.';
    case 'claimed': return 'Taken. Waiting for Bitcoin to confirm it.';
    case 'done': return 'Swapped. This TAC bridges once Bitcoin’s proof on Ethereum has seen it, usually within a few hours.';
    case 'refund-wait': return 'The swap did not go ahead. Your TAC comes back once its timelock runs (about two days from the lock).';
    case 'refunded': return 'The swap did not go ahead. Your TAC is back.';
    case 'desk-took': return 'The desk opened your lock.';
    default: return '';
  }
}
