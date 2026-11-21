# NPC Market Sellers

NPC sellers fill your **buy orders**. The inverse of
[NPC Market Buyers](https://github.com/V0nCleef/EveJS-NPC-Market-Buyers).

Place a buy order in any station. Every 15 minutes each open buy order gets a
chance to be partly filled. Items land in your hangar at the order's station
and are paid from the ISK the order already holds in escrow.

- **Fair-price check.** Your bid is compared with a reference price. At or
  above it, the chance is 35% per check. Below it the chance shrinks, and under
  70% of the reference the order never fills.
- **Random batches.** A successful check delivers a random 0.01%–10% of the
  remaining volume (at least 1 unit, never less than the order's minimum
  volume). Small batches are more common.
- **Reference price.** CCP's public EVE average price (no login needed), with
  the cheapest local sell order in the region as fallback. If neither exists,
  the order is skipped.

## Status

Written for **EveJS 261115.2, Native Windows**.
Get more info here: [EvEjs](https://github.com/evejs-emu/evejs)

## How it works

EveJS already knows how to fill a buy order from NPC ("seed") stock. For each
winning roll the mod lists a short-lived NPC sell order at your bid price in
the same station, asks EveJS to match your buy order against it, then removes
whatever is left of the sell order. EveJS does the delivery and bookkeeping.

Two things make that possible without editing any EveJS file:

- EveJS keeps its buy-order fill routine private. The loader publishes a
  reference to it while the server loads, in memory only.
- The temporary sell order is shown to EveJS as "seed" stock, so items are
  created for the buyer instead of taken from a seller's hangar.

At startup the mod checks that both are available. If not, it does nothing and
logs one line starting with `[npcMarketSellers] inactive`.

## Install

1. Stop the game server and close EVE.
2. Launcher → **Mods → Add ZIP** → pick `NPC-Market-Sellers-0.3.0.zip`.
3. Enable **NPC Market Sellers**, start the server.
4. About a minute after start, the server console shows either
   `[npcMarketSellers] self-check OK` or `[npcMarketSellers] inactive ...`.

Updating: copy your `config/sellers.json` somewhere safe, remove the old
version in the Launcher, add the new ZIP, then put your settings back.

## Settings

Edit `config/sellers.json` with the server stopped.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `dryRun` | `false` | Log what would be sold, change nothing |
| `tickIntervalMinutes` | `15` | Time between checks |
| `priceCheck` | `true` | `false` = every buy order gets the flat chance, whatever the bid |
| `chanceAtReference` | `0.35` | Chance per check when the bid is fair |
| `fullChancePriceRatio` | `1.0` | Bid ÷ reference at which the full chance applies |
| `minimumPriceRatio` | `0.7` | Bid ÷ reference below which nothing fills |
| `batchMinPercent` / `batchMaxPercent` | `0.01` / `10` | Share of remaining volume per fill |
| `batchSkew` | `2` | Higher = small batches more common; `1` = even |
| `maxFillsPerTick` | `50` | Cap on fills per check |
| `includeCorporationOrders` | `false` | Corporation buy orders are skipped by default |
| `onlyTypeIDs` / `excludeTypeIDs` | `[]` | Limit or block item types |
| `reference.source` | `auto` | `auto`, `eveAverage` or `local` |
| `offlineCatchUp.enabled` | `false` | Replay checks missed while the server was off |
| `offlineCatchUp.maxHours` | `24` | Longest offline time that counts |
| `offlineCatchUp.checksPerTick` | `12` | Missed checks replayed per live check |

The settings file lives in the installed mod's own folder
(`mods/npc-market-sellers/config/sellers.json`), not in the server's config
folder.

## Offline catch-up

Off by default. When on, the mod works out at server start how many checks
were missed since the last one it completed (at most `maxHours` worth) and
replays them gradually: `checksPerTick` extra checks alongside each live one.
With the defaults, a full 24 hours (96 checks) is caught up after about two
hours of server time.

Replayed checks use the same chance and batch rules, **current** prices and
the buy orders that exist **now**. An order placed five minutes before
shutdown is treated as if it had been open the whole time. Console lines for
these sales end with `(offline catch-up)`. Only time the server was actually
off is counted, and the queue survives a restart.


## Limits

- No in-game window; activity is in the server console.
- Orders in player-owned structures are untested and may simply never fill.
- Docker is not declared as supported (untested).

## Tests

```sh
node --test test/*.test.js
```

MIT licensed. Loader pattern and order bridge follow
[NPC Market Liquidity](https://github.com/inerdy/EveJS-Mod-Collection) (MIT).
