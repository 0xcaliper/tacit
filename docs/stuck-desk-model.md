# What it costs to swap 100 stuck TAC

The [desk](../btcswap-desk/README.md) pays tracked TAC on Bitcoin. The holder can burn it to Ethereum. The desk keeps the original note and bears the resale risk.

Each row starts with 1,000 tracked TAC and enough stuck inventory to reach the indicated tier **after** the fill. The first three columns show holder payouts after the 1 TAC fee. The last two show desk profit on a pool exit, in TAC.

| Full | Long history | Pool exit | Other unprovable | Sell at 94 | Reverse at 100.25 |
|---:|---:|---:|---:|---:|---:|
| 25% | 96.00 | 94.00 | 92.00 | -3.00 | 3.25 |
| 50% | 94.50 | 92.50 | 90.50 | -1.50 | 4.75 |
| 75% | 92.50 | 90.50 | 88.50 | 0.50 | 6.75 |
| 90% | 89.00 | 87.00 | 85.00 | 4.00 | 10.25 |
| 100% | 84.00 | 82.00 | 80.00 | 9.00 | 15.25 |

Assume 2 TAC carry and 1 TAC in miner fees. Selling for 94 breaks even at an 8% discount. A matched reverse customer paying par plus 0.25% lowers that to 1.75%. Demand is uncertain. The desk receives TAC on Ethereum and must replace its tracked Bitcoin float separately.

At the 3% floor, zero resale costs up to 96 tracked TAC per note. Before flat fees, exposure is at most 242.50 per UTC day and 970 in outstanding inventory. The desk holds back 10% of tracked funds. A refund after 144 blocks can return the payout untracked. It releases the reservation without counting a fill, so the desk pauses for reconciliation.

Regenerate with `node scripts/stuck-desk-table.mjs --write`. Verify with `node scripts/stuck-desk-table.mjs --check`.
