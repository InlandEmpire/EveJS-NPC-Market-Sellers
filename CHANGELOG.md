# Changelog

## 1.0.1

- **EveJS 261130.2.** Checked against the 261130.2 market service, game store
  and market daemon. The buy-order fill routine, seeded sell settlement, escrow
  records, order notices and the market daemon calls the mod uses are
  unchanged. The game store no longer flushes market escrow records and wallet
  changes to disk on every write. It now saves them in batches, and the mod
  follows that. 261126.2 and 261115.2 stay supported.
- `node tools/check-evejs.js <EveJS-Server>` checks an EveJS installation for
  everything the mod uses, without starting it. `EVEJS_ROOT=<EveJS-Server>
  node --test test/` runs the same check as a test.

## 1.0.0

First stable release. Tested on a live EveJS 261126.2 server.

- **EveJS 261126.2.** Checked against the 261126.2 market service: the buy-order
  fill routine, seeded sell settlement, escrow records and order notices the mod
  uses are unchanged. 261115.2 stays supported.
- **In-game window.** Neocom → **Mods → NPC Market Sellers** (the EveJS
  Launcher's shared Mods menu) opens a window with:
  - *My buy orders*: every open buy order with its fair price, your bid as a
    share of it, the chance per check, expected time to the first delivery,
    the batch size range, remaining/ordered and what NPC sellers delivered so far.
  - *Recent NPC sales*: the last 30 days of deliveries with price, quantity and
    the odds at the time.
  - *Settings*: every setting, with explanations. The server owner and GMs can
    change them in game; everyone else sees them read-only.
- **Fair price in the Buy window.** The market's Buy window (advanced buy
  order and simple buy) shows the fair price, your bid's share of it, the
  chance per check and the batch size, updating as you type.
- **Launcher Configure form** for the same settings, and settings now apply
  from the next check without a server restart (in game, Launcher or text editor).
- **Launcher update checks.** The mod declares its GitHub release source
  (InlandEmpire/EveJS-NPC-Market-Sellers); *Mods → Check mod updates* offers
  new versions. `config/sellers.json` is kept across updates.
- A disabled mod (`"enabled": false`) can now be switched on from the window.
- A settings file with an error no longer stops a running server: it keeps the
  previous settings and the window shows the problem.
- `node tools/build-release.js` builds the release ZIP and its `.update.json`.

## 0.3.0

- Offline catch-up: replay checks missed while the server was off.

## 0.2.0 and earlier

- NPC sellers fill buy orders in random batches through EveJS's own seeded
  sell settlement, with a fair-price check.
