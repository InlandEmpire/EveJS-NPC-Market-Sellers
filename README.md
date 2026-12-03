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

## In game

- **Buy window.** The market's Buy window shows a strip under the order
  details: the fair price and its source, your bid as a share of it, the
  chance per check, how long the first delivery should take, and the batch
  size range. It updates as you change price or quantity. For an immediate
  (simple) purchase it shows the fair price and reminds you that NPC sellers
  fill orders that stay on the market.
- **Neocom → Mods → NPC Market Sellers** opens the mod's window:
  - **My buy orders**: each open buy order with bid, fair price, chance per
    check, remaining / ordered, next batch size and what NPC sellers have
    delivered so far. A row that will not fill says why (bid too low, no fair
    price, excluded item, ...). Hover a row for all details.
  - **Recent NPC sales**: the last 30 days of deliveries (up to 500), newest
    first, with the odds at the time. Offline catch-up sales are marked.
  - **Settings**: every setting with an explanation. The server owner and GMs
    can change them here (Save); other accounts see them read-only.
    *Run a check now* (staff only) runs one check immediately.

The Mods button is the EveJS Launcher's shared in-game Mods menu, also used by
NPC Market Buyers. The window's code is delivered by the Launcher at login;
nothing in the EVE client is patched on disk.

## Status

Written for **EveJS 261130.2** (and 261126.2, 261115.2), **Native Windows**.

**Tested:** version 1.0.0 was run on a live EveJS 261126.2 server with the EVE
client (build 3724492). Version 1.0.1 was checked offline against EveJS
261130.2. Its market service still has the buy-order fill routine, seeded sell
settlement, escrow records and order notices the mod uses, unchanged. Its
market daemon answers the mod's calls the same way. Automated tests cover the engine, settings
saving, the in-game window's server calls and the release package, and run the
client window code against stand-ins for the EVE UI using the server's real
answers.

**Back up your server data before first use**, then try one cheap buy order.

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

The in-game window talks to the server through `NpcSellers*` calls added to
EveJS's market service the same way (in memory, at load).

At startup the mod checks that all of this is available. If not, it does
nothing and logs one line starting with `[npcMarketSellers] inactive`.

## Install

1. Stop the game server and close EVE.
2. Launcher → **Mods → Add ZIP** → pick `NPC-Market-Sellers-<version>.zip`
   from the [latest release](https://github.com/InlandEmpire/EveJS-NPC-Market-Sellers/releases/latest).
3. Enable **NPC Market Sellers**, start the server, connect with EVE.
4. About a minute after start, the server console shows either
   `[npcMarketSellers] self-check OK` or `[npcMarketSellers] inactive ...`.

Use the release ZIP, not GitHub's "Source code" download.

## Updating

**From 1.0.0 on:** Launcher → **Mods → Check mod updates**, then the offered
**Update** button. Stop the server and close EVE first. Your
`config/sellers.json` is kept.

**From 0.3.0 or earlier** (no update source declared yet): one manual update.
Copy your `config/sellers.json` somewhere safe, remove the old version in the
Launcher, add the new ZIP, enable it, then put your settings back.

## Settings

Three ways to change them, all writing `config/sellers.json` in the mod's
folder (`mods/npc-market-sellers/config/sellers.json`):

- in game: Mods → NPC Market Sellers → **Settings** (server owner / GMs),
- Launcher: Mods → NPC Market Sellers → **Configure**,
- any text editor.

Changes apply from the next check; no restart needed (except the first-check
delay). If the file has an error while the server runs, the mod keeps the
previous settings and the window shows the problem. A file that is broken at
server start keeps NPC sellers off.

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `dryRun` | `false` | Log what would be sold, change nothing |
| `tickIntervalMinutes` | `15` | Time between checks |
| `initialDelaySeconds` | `60` | First check after server start |
| `priceCheck` | `true` | `false` = every buy order gets the flat chance, whatever the bid |
| `chanceAtReference` | `0.35` | Chance per check when the bid is fair |
| `fullChancePriceRatio` | `1.0` | Bid ÷ reference at which the full chance applies |
| `minimumPriceRatio` | `0.7` | Bid ÷ reference below which nothing fills |
| `batchMinPercent` / `batchMaxPercent` | `0.01` / `10` | Share of remaining volume per fill |
| `batchSkew` | `2` | Higher = small batches more common; `1` = even |
| `maxFillsPerTick` | `50` | Cap on fills per check |
| `includeCorporationOrders` | `false` | Corporation buy orders are skipped by default |
| `onlyTypeIDs` / `excludeTypeIDs` | `[]` | Limit or block item types (in game: comma separated) |
| `reference.source` | `auto` | `auto`, `eveAverage` or `local` |
| `reference.cacheHours` | `12` | How long EVE average prices are reused |
| `offlineCatchUp.enabled` | `false` | Replay checks missed while the server was off |
| `offlineCatchUp.maxHours` | `24` | Longest offline time that counts |
| `offlineCatchUp.checksPerTick` | `12` | Missed checks replayed per live check |

## Offline catch-up

Off by default. When on, the mod works out at server start how many checks
were missed since the last one it completed (at most `maxHours` worth) and
replays them gradually: `checksPerTick` extra checks alongside each live one.
With the defaults, a full 24 hours (96 checks) is caught up after about two
hours of server time.

Replayed checks use the same chance and batch rules, **current** prices and
the buy orders that exist **now**. An order placed five minutes before
shutdown is treated as if it had been open the whole time. They are marked
*offline catch-up* in the window and the console. Only time the server was
actually off is counted, and the queue survives a restart.

## Limits

- Orders in player-owned (Upwell) structures fill only while the buying
  character still has market access there (the structure's own access rules
  decide). From 1.0.2 on; earlier versions never filled them on EveJS 261126.2+.
- The window lists personal buy orders; corporation orders are filled (when
  enabled) but not listed.
- Window text is English (the Mods menu label is translated).
- Docker is not declared as supported (untested).

## Development

```sh
node --test test/            # Node 22+; the client check also needs Python 3
node tools/check-evejs.js <path to EveJS-Server>  # does this EveJS still have what the mod uses?
node tools/build-release.js  # dist/NPC-Market-Sellers-<version>.zip + .update.json
```

`check-evejs.js` does not start EveJS or open its database. With
`EVEJS_ROOT=<path to EveJS-Server>` set, `node --test test/` runs it too. When
a new EveJS version passes, add it to `compatibility.evejsVersions`.

MIT licensed. Loader pattern and order bridge follow
[NPC Market Liquidity](https://github.com/inerdy/EveJS-Mod-Collection) (MIT).
In-game window and buy-window advice follow the design of
[NPC Market Buyers](https://github.com/V0nCleef/EveJS-NPC-Market-Buyers).
EVE Online belongs to CCP Games; this is an unaffiliated community mod.
