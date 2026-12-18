# Bitcoin-to-Bitcoin swap desk

TAC whose history the bridge's proof does not follow (a note whose lineage passes a Bitcoin shielded-pool exit, for one) cannot be
burned to Ethereum. The desk swaps it, on Bitcoin, for the same amount less a fee of TAC the proof does follow; the holder then
bridges with the ordinary one-transaction burn. No provider on Ethereum is involved.

The swap is two Bitcoin locks, so neither side can be left half-paid (`dapp/btcswap.js`):

1. The holder locks its note to the desk's key plus an adaptor point T, refundable to the holder after `csvHolder` blocks.
2. The desk checks that lock on the chain and locks tracked TAC to a MuSig2 key of both parties (`dapp/musig2.js`), refundable to
   the desk after `csvDesk` blocks.
3. The holder checks the desk's lock (key, opening, that the proof follows it) and claims it by key path; the desk's half of that
   signature is adapted to T, so the claim the holder publishes gives the desk t. A key-path claim keeps the note tracked.
4. The desk reads t from the claim and opens the holder's lock.

## Run

```
cp btcswap-desk/config.example.json btcswap-desk/config.json
BTCSWAP_DESK_KEY=<64 hex> node btcswap-desk/server.mjs --dry-run    # answers /info and /quote, advances nothing
BTCSWAP_DESK_KEY=<64 hex> node btcswap-desk/server.mjs
```

Node 22, from the repository root. The key's P2WPKH address holds the desk's TAC and the sats that fund its transactions; fund it
with TAC the proof follows (the Bridge tab says which notes those are) and a few hundred thousand sats. `/info` shows the tracked
TAC on hand. Keep `dataDir` on a persistent disk: each swap record is its safety state (the signing sessions above all).

## HTTP

| | |
|---|---|
| `GET /info` | key, asset, limits, fee, timelocks, tracked TAC on hand |
| `POST /quote {amount}` | a quote: what the holder locks, what the desk locks back |
| `POST /offer {quoteId, offer}` | the holder's confirmed lock |
| `GET /swap/<id>` | the swap's phase and, once confirmed, the desk's lock |
| `POST /swap/<id>/nonce`, `/sign` | the claim's two signing rounds, signed by the holder's key |

## What the desk risks

A holder who stops after the desk locks costs the desk its lock until `csvDesk` runs; the refund is a script-path spend, so that TAC
comes back untracked. Such TAC is still TAC on Bitcoin (it sells into the shielded pool as well as any).

## Stuck intake (optional)

Omit `stuck` for v1. The example starts paused. Check the asset and etch outpoint, fund tracked notes and fees, then run `--dry-run`. Set `paused` false and restart to open. In the Bridge tab, enter the desk URL or use `?desk=` with its HTTPS base.

- `POST /stuck/quote {outpoint, amount}` checks one confirmed note. Omit the base-unit amount to inspect only. A pool exit or more than 255 transfers blocks a regular swap. Unknown history fails closed on both routes.
- `POST /stuck/accept {quoteId, nonce, offer}` binds the quote to the lock input for 120 seconds. Retry the identical request. Keep the wallet online through settlement or refund.
- `GET /stuck/stats` shows aggregate balances, reservations, fills and limits. The [model](../docs/stuck-desk-model.md) prices inventory after the fill. Pending swaps count across UTC midnight.

Run `touch btcswap-desk/data/paused` (adjust for `dataDir`) to stop new business while existing swaps drain. Remove it to resume. Config and `BTCSWAP_DESK_PAUSED=1` take effect at startup. A refund or loss trips `autoPauseOnRefund` by default.

Keep one writer per data directory. Before reopening after a trip or crash, stop the writer, back up the directory and reconcile swaps, used quotes, pending reservations and tracked balances against the chain. Clear `pauseReason` in `stuck-intake/intake.json` to `null` only after reconciliation. Never roll back signing or nonce state. Only `lineage-cache.json` is disposable.

## Reverse recycling

1. Follow the [LP setup](../fastbridge-lp/README.md) with separate storage, `reverse.enabled` and `reverse.only` true. Verify zero forward availability and check `/reverse/info`. Fund reverse miner fees and gas. Keep keys private.
2. With the same dedicated root for `FB_LP_KEY` and `BTCSWAP_DESK_KEY`, verify the derived destination with `node tools/fastbridge-lp-reverse-status.mjs`. For a separate wallet, set `stuck.recycle.reverseAddress` and supply its matching child key via `BTCSWAP_REVERSE_KEY`.
3. Start with `mode: "off"`. Restart in `"dry"` to log plans alongside real swaps. The server's `--dry-run` skips recycling. Check one settled fill before enabling `"on"`. Defaults allow one untracked stuck note of 5–100 TAC every 900 seconds, 250 per UTC day, 500 at the destination and 25,000 sats per pair.
4. An uncertain send blocks the next one. Pause and compare the input spender and saved pair in `recycle/recycle.json` with the chain. Never resend blindly. Confirmed transfers reduce desk inventory automatically. The separate LP keeps running.
