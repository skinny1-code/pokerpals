# NetNet hosted PokerPals template submission

## Scope
A new, practice-only, 2–8-human-player Texas Hold'em template for Net Forge. No transferable token, wallet connection, deposits, withdrawals, stakes of monetary value, or settlement contracts. This is independent of PokerVsPlayer's existing testnet platform.

## Implementation candidate
- [RulesGenre implementation and repeatable assertions](eight-seat/rules.mjs)
- [Local Net Forge 0.2.0 installer, adapter, and eight-seat UI](eight-seat/install.mjs)
- [Eight independent Chromium clients integration test](eight-seat/browser-test.mjs)
- [CI workflow](../../.github/workflows/netforge-pokerpals-eight.yml)

Local rehearsal:
```bash
node integrations/netforge/eight-seat/install.mjs --test
node integrations/netforge/eight-seat/install.mjs pokerpals-netforge-eight
cd pokerpals-netforge-eight
npm run play -- --players 8
```
The local candidate is an isolated compatibility overlay on the cards template; it is NOT the hosted template. It modifies only a new local installation and explicitly checks versions. Each seated player presses Ready; the server deals only after at least two seated players are ready and all seated players have confirmed.

## Hosted integration request
Net Forge 0.2.0's official import accepts only src/game.ts and src/names.json for one of the existing templates. Cards has a two-player cap and combat rules. The hosted production room server is not published in the open-source repository. A Studio import of the overlay would lose both the new rules and browser UI.

Requested upstream changes (not yet accepted by NetNet):
1. Add a dedicated template identifier, e.g. poker, to engine/API template enumeration, the template catalog, room registry, and Studio selector.
2. Register the poker rules implementation behind the RulesGenre/SimAdapter interface, with eight room seats and per-player view filtering. Keep client and server protocol versions in sync.
3. Add a poker template package with the supplied manifest and browser UI adapted from the candidate; replace the local cards alias with poker. Wire headless test harness to the poker genre.
4. Expose a declarative pokerTable schema for supported options such as maxSeats (2–8), startStack, blinds, turn timer, and free practice reset. Do not allow unrestricted executable client/server uploads.
5. Permit a free-practice-only manifest in the hosted service without earn rules or stake routes; do not register any monetary economy for this game.
6. Run hosted validation and eight-client test, including concurrent joins, privacy, side-pot cases, disconnects, and explicit denial of money endpoints. Use secure server randomness if the threat model requires unpredictability; the current replay PRNG is not cryptographically secure.
7. Only after the new template is registered can PokerPals push declarative src/game.ts and src/names.json to its authenticated Studio draft and publish a NetNet listing.

References:
- https://forge.netnet.capital/docs/guides/deploy-and-host
- https://forge.netnet.capital/docs/guides/online-card-game
- https://github.com/netnetdev/net-forge

## Release boundaries
Local rule assertions are not hosted validation. Browser CI is a separate gate; results are in GitHub Actions. No official Studio listing or publication is claimed. No source or credentials have been sent to NetNet. The replay PRNG, disconnect/refund policy, public-server abuse controls, and any third-party production integration require independent review before any non-practice use.
