# leverage-yield-test

End-to-end smoke-test harness for the Sodax **LeverageYieldVault** on Sonic.

The vault is an ERC-4626 leveraged-staking vault: users deposit weETH, the vault
borrows WETH from AAVE against it, swaps borrowed WETH back into weETH, and
re-supplies to AAVE. Net position is a leveraged long on the weETH/WETH peg.

This repo doesn't contain the contract — it's a CLI that drives the deployed
vault through deposits, leverage rebalances, deleverage, and cross-chain
withdrawals.

---

## Layout

| File           | Purpose                                                                              |
| -------------- | ------------------------------------------------------------------------------------ |
| `vault.js`     | Main CLI. One command per smoke-test step (status, deposit, tick, withdraw, etc.).   |
| `backend.js`   | Keeper loop — polls the vault and calls `tick()` whenever LTV drifts out of band.    |
| `solver.sh`    | POSTs an intent tx hash to the Sodax solver API to nudge a fill.                     |
| `relay.sh`     | Submits a spoke-chain tx hash to the cross-chain relay endpoint.                     |
| `.env.example` | Template for the secrets / addresses you need to fill in.                            |

---

## Prerequisites

- Node 18+
- A funded private key on the **spoke chain** (Arbitrum) holding weETH
- Read access to the Sonic RPC
- The deployed addresses for the vault, hooks, intents, asset-manager, etc.
- Access to the relay submit endpoint (for cross-chain ops)

```bash
npm install
cp .env.example .env
# edit .env with your values
```

> **Never commit `.env`** — it contains a private key. `.gitignore` excludes it.

---

## Environment variables

All addresses are EVM-checksummed.

| Var                    | What it is                                                                |
| ---------------------- | ------------------------------------------------------------------------- |
| `PRIVATE_KEY`          | Signing key. Same key is used on spoke and hub.                           |
| `SPOKE_RPC`            | RPC URL for the spoke chain (Arbitrum).                                   |
| `SPOKE_CHAIN_ID`       | Sodax-internal chain ID for the spoke (Arbitrum = `23`).                  |
| `SPOKE_ASSET_MANAGER`  | `SpokeAssetManager` on the spoke.                                         |
| `SPOKE_WEETH`          | weETH ERC-20 on the spoke.                                                |
| `SONIC_RPC`            | RPC URL for the hub (`https://rpc.soniclabs.com`).                        |
| `HUB_CHAIN_ID`         | Sodax-internal hub chain ID (Sonic = `146`).                              |
| `VAULT_PROXY`          | Deployed `LeverageYieldVault` proxy address.                              |
| `SONIC_WEETH`          | sodaWEETH (Sodax's hub-side wrapped weETH) — also the vault's `asset()`.  |
| `HUB_ASSET_TOKEN`      | Hub-side AssetToken that bridges to / from spoke weETH.                   |
| `HUB_ASSET_MANAGER`    | Hub-side `AssetManager` that handles outbound bridging.                   |
| `WALLET_FACTORY`       | Hub `WalletFactory` used to derive the user's hub wallet from spoke key.  |

### Switching the spoke chain

The hub side (Sonic) is fixed. To run the same flow from a different spoke
chain (Avalanche, Base, Polygon, etc.), only **four** env vars change — no
code edits needed:

| Var                   | Replace with                                                         |
| --------------------- | -------------------------------------------------------------------- |
| `SPOKE_RPC`           | RPC URL for the new spoke chain.                                     |
| `SPOKE_CHAIN_ID`      | Sodax-internal chain ID for that spoke.                              |
| `SPOKE_ASSET_MANAGER` | `SpokeAssetManager` deployed on that spoke.                          |
| `SPOKE_WEETH`         | weETH (or whatever asset) ERC-20 on that spoke.                      |

`PRIVATE_KEY` and the hub-side vars stay the same. The `WalletFactory` will
derive a new hub wallet for your address under the new `SPOKE_CHAIN_ID`, so
your existing hub-wallet shares from another spoke aren't reachable from the
new spoke — bridge in fresh.

---

## Quick start

```bash
# Snapshot
node vault.js status

# Set the solver (one-time, owner only)
node vault.js set-solver <REAL_SOLVER>

# Bridge weETH from Arbitrum into the vault on Sonic
node vault.js xdeposit 0.01                  # dry-run
node vault.js xdeposit 0.01 --execute        # broadcast + relay submit

# Wait for the relay (~1-2 min), then trigger leverage
node vault.js status                         # confirm hub wallet has shares
node vault.js tick                           # creates Leveraged intent + auto-submits to solver
node vault.js position                       # poll until LTV moves

# Force deleverage to test the unwind path
node vault.js set-target-ltv 5000
node vault.js tick
node vault.js position

# Bridge back to Arbitrum
node vault.js max-withdraw --hub             # see what's freely withdrawable
node vault.js xwithdraw 0.005 --execute
```

Run `node vault.js help` for the full command reference.

---

## Cross-chain architecture

```
Arbitrum (spoke)                         Sonic (hub)
───────────────                          ───────────────────────────────
weETH (user EOA)                         sodaWEETH ←→ HUB_ASSET_TOKEN
                                                       ↓
SpokeAssetManager.transfer(...)          hub wallet executes hookData:
       │                                   1. AssetToken.approve(sodaWEETH)
       ├── bridge ────────────────► hub    2. sodaWEETH.deposit(AssetToken, amount)
       │   (via relay   Connection)        3. sodaWEETH.approve(LeverageYieldVault)
       │                                   4. LeverageYieldVault.deposit(amount, hubWallet)
       │
       └── on-chain tx hash ────────────► relay.sh / submit.sh ────► relay backend
                                                                       (forwards to hub)
```

Each user has a deterministic **hub wallet** on Sonic, derived from their
spoke-chain address via `WalletFactory.getDeployedAddress`. All vault shares
are held in the hub wallet, not the user's EOA. `vault.js status` shows both
balances side-by-side.

---

## Smoke-test plan

A reference sequence covering every code path. Run with `≤ 0.02` weETH unless
you've already validated the flow — slippage is bounded but real (~1% per
swap, ~3% over a full leverage→deleverage round trip).

| Step | Command                                | What it tests                                  |
| ---- | -------------------------------------- | ---------------------------------------------- |
| 1    | `status`                               | Read path, env config sanity                   |
| 2    | `set-solver <addr>`                    | Solver rotation                                |
| 3    | `xdeposit <amt> --execute`             | Cross-chain bridge in + vault deposit          |
| 4    | `tick` × N                             | Step-by-step leverage convergence              |
| 5    | `position`                             | Position read after each tick                  |
| 6    | `withdraw 0.001`                       | Partial sync withdraw against HF cap           |
| 7    | `set-target-ltv 5000` then `tick`      | Single-step deleverage                         |
| 8    | `max-withdraw --hub`                   | Verify free surplus opens after deleverage     |
| 9    | `xwithdraw <amt> --execute`            | Cross-chain bridge out                         |

Edge cases (no funds at risk):

| Command                       | Expected revert            |
| ----------------------------- | -------------------------- |
| `deposit 0`                   | `InvalidAmount`            |
| `withdraw <huge>`             | `InsufficientHealthFactor` |
| `set-target-ltv 100` (with tolerance ≥ 100) | `InvalidLTV`  |

---

## Notes & caveats

- **First deposit** locks `1e6` wei of the asset to `0xdEaD` permanently. This
  defends against the ERC-4626 inflation-by-donation attack. After the first
  deposit, all subsequent users mint shares at near-1:1.
- **Tolerance band**: the vault treats `[targetLTV − tolerance, targetLTV +
  tolerance]` as the no-action zone. `tick` is a no-op inside the band.
- **Convergence**: leverage is single-step (`borrow = target × collateral −
  debt`). Each tick brings LTV closer to target asymptotically — usually 6–10
  ticks to settle near a fresh target. Deleverage hits target in one step.
- **HF floor**: `_beforeLeverageUp` refuses to take a step that would drop HF
  below `minHealthFactor`. The effective LTV ceiling is `liqThreshold /
  minHealthFactor`. With eMode 1 (`liqThreshold = 0.97`) and `minHF = 1.10`,
  the practical ceiling is ~88% LTV, regardless of `targetLTV`.
- **Solver dependency**: `tick` only *creates* an intent on chain. The Sodax
  solver fills it asynchronously. `vault.js tick` auto-POSTs to the solver
  API via `solver.sh` so you don't have to babysit each fill.
- **`maxWithdraw` clamp**: synchronous withdrawals are capped at the surplus
  collateral above the HF floor. Anything beyond requires deleverage first.
  Use `node vault.js max-withdraw --hub` to see the live cap.

---

## Related

- The contracts live in a separate repo (Sodax monorepo).
  `LeverageYieldVault` is a UUPS-upgradeable ERC-4626 sitting on top of the
  Sodax-forked AAVE pool on Sonic.
- The relay code referenced by `relay.sh` and the `submit.sh` invocation lives
  in another internal repo.

This harness assumes those exist and are operating; it doesn't deploy or
maintain them.
