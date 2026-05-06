# LeverageYieldVault — Mainnet Smoke Test Report

**Date:** 2026-04-23
**Network:** Sonic (chain ID 146) hub, Arbitrum (chain ID 23) spoke
**Vault proxy:** `0xD09de2f5070699A909c0FD32fb5A909d3886701D` (UUPS)
**Initial implementation:** `0xeD8Fd210c2B1999fA38D6bd72c1e534AbF6C3078`
**Patched implementation:** `0xAb9386f55Cb88293bC75Ae022579C2cFEc7de2Ca`

---

## 1. Executive summary

Live end-to-end smoke test of `LeverageYieldVault` driven from Arbitrum, exercising the full deposit → leverage → deleverage → withdraw cycle against the production AAVE pool on Sonic.

**Outcome.** All targeted code paths behaved as designed. One implementation bug surfaced (arithmetic underflow in `_rebalance` when `targetLTV ≤ ltvTolerance`); patched and live-upgraded mid-test, then re-verified post-unwind. End-to-end round-trip cost on a 0.015 weETH test position was **0.000294 weETH (~0.96%)** — well below the 3% budgeted ceiling.

**Verdict.** Vault behaves correctly. One contract patch deployed. No funds at risk identified.

---

## 2. Test environment

### Configuration (initial deployment)

| Parameter | Value |
|---|---|
| Asset | `sodaWEETH` (`0xCb6B152D3a943f25157381aFcA7fEFCD2ef5a357`) |
| Borrow token | `sodaETH` (`0x4effB5813271699683C25c734F4daBc45B363709`) |
| Pool | `0x553434896D39F867761859D0FE7189d2Af70514E` |
| Price feed | `0x6fa5fc7f9b7af222ec2348135b7de53c142c2f1f` (Chainlink V2-compat wrapper) |
| eMode category | 1 (`"ETH Staking"`), max LTV 9500, liq threshold 9700 |
| `targetLTV` | 8500 bps |
| `ltvTolerance` | 300 bps |
| `minHealthFactor` | 1.20 (later changed to 1.10) |
| `slippageTolerance` | 100 bps |

### Test funds

| | Amount |
|---|---|
| Starting weETH on Arbitrum | 0.030644 |
| Bridged into vault | 0.015000 |
| Held in reserve | 0.015644 |

---

## 3. Test scenarios and observations

### 3.1 Zero-amount deposit guard

| | |
|---|---|
| **Action** | `node vault.js deposit 0` |
| **Expected** | Revert with `InvalidAmount()` selector `0x2c5211c6` |
| **Observed** | `✗ execution reverted (unknown custom error) data: 0x2c5211c6` ✅ |

Custom-error selectors are not in the JS ABI by default, hence "unknown" — but `0x2c5211c6 = bytes4(keccak256("InvalidAmount()"))`, confirmed.

### 3.2 Cross-chain deposit

| | |
|---|---|
| **Action** | `xdeposit 0.015 --execute` from Arbitrum |
| **Expected** | 0.015 weETH bridges → hub wallet executes the 4-step hookData (approve, sodaWEETH wrap, approve, vault deposit) |
| **Observed** | Bridge tx `0xd4cfbf...` confirmed in 1 block; relay returned `{"success": true}`. Hub wallet `0xC80054b0881086935b77e4A8555d3e6D5b0D15Bd` received 0.014999 shares; DEAD = 1,000,000 shares; vault `collateral = 0.015`, `debt = 0`. ✅ |

The DEAD-shares first-deposit defense engaged correctly on the very first deposit into the vault.

### 3.3 Leverage convergence

Repeated `tick` then `solver.sh <hash>` (later auto-submitted by vault.js) and polled `position`. Each tick borrows `targetLTV × collateralInBT − currentDebt`.

| Tick | LTV before | Borrow (sodaETH) | LTV after | HF after |
|------|------------|--------------------|-----------|----------|
| 1    | 0.00%      | 0.013950           | 45.91%    | 2.11     |
| 2    | 45.91%     | 0.011874           | 61.09%    | 1.59     |
| 3    | 61.09%     | 0.010106           | 68.58%    | 1.41     |
| 4    | 68.58%     | 0.008599           | 73.00%    | 1.33     |
| 5    | 73.00%     | 0.007316           | 75.89%    | 1.28     |
| 6    | 75.89%     | 0.006222           | 77.90%    | 1.25     |
| 7    | 77.90%     | 0.005290           | 79.36%    | 1.22     |
| 8    | 79.36%     | 0.004497           | 80.46%    | 1.21     |
| 9    | 80.46%     | (no intent)        | 80.46%    | 1.21     |

**Tick 9 was a no-op.** `_beforeLeverageUp` returned false because the projected post-borrow HF would have dropped below `minHealthFactor = 1.20`. This is the safety contract working — the effective LTV ceiling is `liqThreshold / minHF = 0.97 / 1.20 = 80.83%`.

✅ Convergence shape and HF-floor enforcement both correct.

### 3.4 Lowering `minHealthFactor` to continue toward target

| | |
|---|---|
| **Action** | `node vault.js set-min-hf 1.10` |
| **Expected** | New ceiling = `0.97 / 1.10 = 88.2%`; subsequent ticks should resume |
| **Observed** | Setter succeeded (gas 35057). Continued: 80.46% → 81.31% → 81.98% → 82.51%, then no-op (inside band). ✅ |

| Tick | LTV before | LTV after |
|------|------------|-----------|
| 9'   | 80.46%     | 81.31%    |
| 10   | 81.31%     | 81.98%    |
| 11   | 81.98%     | 82.51%    |
| 12   | 82.51%     | (no-op)   |

Tick 12 correctly stopped — `82.51%` is inside the tolerance band `[targetLTV − ltvTolerance, targetLTV + ltvTolerance] = [82, 88]`. Vault treats this as "at target." ✅

### 3.5 Partial cross-chain withdraw against HF cap

| | |
|---|---|
| **Action** | `xwithdraw 0.005 --execute` (hub wallet `maxWithdraw` was 0.005528) |
| **Expected** | Succeeds; collateral drops by 0.005, debt unchanged, LTV jumps |
| **Observed** | ✅ |

```
                  before        after
collateral:       0.086042      0.081042   (−0.005)
debt:             0.077681      0.077681   (unchanged)
LTV:              82.51%        87.60%
HF:               1.176         1.107      (just above minHF = 1.10)
```

`maxWithdraw` accurately reported the surplus over the HF floor; the user pulled the maximum the vault would allow synchronously. ✅

### 3.6 Forced single-step deleverage

| | |
|---|---|
| **Action** | `set-target-ltv 5000` then `tick` |
| **Expected** | Single step computes exact repay to land at 50% target |
| **Observed** | `Deleveraged: assetWithdrawn=0.061564, repay=0.066691` ✅ |

```
                  before        after
collateral:       0.081042      0.019478   (−0.0616)
debt:             0.077681      0.010605   (−0.0670)
LTV:              87.60%        49.76%
HF:               1.107         1.949
```

Algebraic check confirms the math:
```
numerator   = 0.077681 × 10000 − 5000 × 0.0887 = 333.31
denominator = 10000 − 5000                     = 5000
repay       = 333.31 / 5000                    = 0.0667 ✅
```

### 3.7 Second cross-chain withdraw

| | |
|---|---|
| **Action** | `xwithdraw 0.008 --execute` |
| **Expected** | Succeeds (maxWithdraw was 0.008486 after deleverage) |
| **Observed** | Bridged 0.008 sodaWEETH back to Arbitrum. ✅ Remaining position: collateral 0.011478, debt 0.010605, LTV 84.44%, HF 1.149. |

Position still leveraged at this point because partial withdraw left a small leveraged stub.

### 3.8 Bug discovery: arithmetic underflow in `_rebalance`

| | |
|---|---|
| **Action** | `set-target-ltv 100` (1% target, with tolerance still 300), then `tick` |
| **Expected** | Compute large repay, single-step deleverage to ~1% |
| **Observed** | `tick` reverted with `Panic(0x11)` (arithmetic overflow). |

**Root cause.** In `_rebalance`:
```solidity
if (currentLTV < targetLTV - ltvTolerance) { ... }   // 100 - 300 underflows
```
`VaultValidation.validateLtvAgainstPool` enforced `targetLTV + ltvTolerance ≤ poolMax` but never checked `targetLTV > ltvTolerance`. Solidity 0.8 caught the underflow with the panic, so funds were not at risk — but every `tick` would have reverted in this state.

**Severity.** Medium. Only the owner can reach this state (`setTargetLTV` is `onlyOwner`). Self-DoS only; no exploit path. Fail-safe revert.

### 3.9 Workaround used during the test

Lowered tolerance below the new target so the underflow path was avoided:
```bash
node vault.js set-tolerance 50            # tolerance 0.5%, target 1%
node vault.js tick                        # works
```
Single deleverage step then took the position to 0% LTV in one shot:
```
collateral:       0.011478 → 0.001706
debt:             0.010605 → 0.000000
LTV:              84.44%   → 0%
```
The `Deleveraged` event reported `repay = 0.010585`, virtually matching the entire remaining debt.

### 3.10 Final cross-chain withdraw

| | |
|---|---|
| **Action** | `xwithdraw 0.001706 --execute` |
| **Expected** | Brings the position to fully empty; bridges last sodaWEETH back to Arbitrum |
| **Observed** | ✅. Vault state post-withdraw: `totalAssets ≈ 0`, position empty, DEAD shares (1e6) still locked. |

### 3.11 Hotfix: contract patch + UUPS upgrade

After the test sequence, deployed and upgraded:
1. Added `if (targetLTV <= ltvTolerance) revert InvalidLTV();` to `VaultValidation.validateLtvAgainstPool`.
2. Added 2 regression tests covering both setter directions.
3. `forge build` confirmed the library is `internal` (inlined into the consumer; no library deployment needed).
4. Deployed new implementation `0xAb9386f55Cb88293bC75Ae022579C2cFEc7de2Ca`.
5. Verified on Sonicscan (forge `verify-contract`).
6. UUPS upgrade via `upgradeToAndCall(newImpl, 0x)` from the owner key.
7. Confirmed `getImplementation()` returned the new address.

### 3.12 Patch verification (post-unwind)

Reproduced the bug-trigger conditions on the upgraded contract — the patched setter now rejects them at validation time:

| Action | Pre-patch behavior | Post-patch observation |
|---|---|---|
| `set-target-ltv 100` (tolerance currently 50) | success | success ✅ (allowed: 100 > 50) |
| `set-tolerance 300` (target currently 100) | success → next `tick` panics | reverted `0x5e544952` = `InvalidLTV()` ✅ |
| `set-target-ltv 8500` then `set-tolerance 300` | success | success ✅ |
| `set-target-ltv 100` (tolerance currently 300) | success → next `tick` panics | reverted `0x5e544952` = `InvalidLTV()` ✅ |

Patch confirmed live. The setter now enforces the invariant at write time, so the underflow path can never be reached.

---

## 4. Performance metrics

### Cost ledger (0.015 weETH test position)

| | weETH on Arbitrum |
|---|---|
| Starting balance | 0.030644 |
| After `xdeposit 0.015` | 0.015644 |
| After `xwithdraw 0.005` | 0.020644 |
| After `xwithdraw 0.008` | 0.028644 |
| After `xwithdraw 0.001706` | 0.030350 |
| **Total cost over full cycle** | **0.000294 weETH (≈ 0.96%)** |

The 1% `slippageTolerance` cap was never breached; solver consistently delivered tighter than the floor on the correlated weETH/sodaETH pair.
---

## 5. Code paths verified

| Path | Status |
|---|---|
| `deposit(0)` revert (`InvalidAmount`) | ✅ |
| Cross-chain deposit (spoke → hub wallet → vault) | ✅ |
| First-depositor DEAD_SHARES lock (1e6) | ✅ |
| Step-by-step leverage convergence | ✅ |
| `_beforeLeverageUp` HF floor enforcement | ✅ |
| `setMinHealthFactor` adjusting effective ceiling | ✅ |
| Tolerance-band no-op | ✅ |
| `setTargetLTV` validation against pool max LTV | ✅ |
| Single-step deleverage formula | ✅ |
| Multi-stage deleverage (87.60% → 49.76% → 0%) | ✅ |
| `maxWithdraw` HF-aware clamping | ✅ |
| Partial sync withdraw | ✅ (×3) |
| Cross-chain bridge out | ✅ (×3) |
| Solver auto-submit (`solver.sh` integration) | ✅ |
| UUPS upgrade flow | ✅ |
| Patched `targetLTV > ltvTolerance` invariant | ✅ |

---

## 6. Issues found

| # | Severity | Issue | Status |
|---|----------|-------|--------|
| 1 | Medium | `_rebalance` underflow when `targetLTV ≤ ltvTolerance` | Patched + upgraded + verified live |

No other issues observed.

---

### Operational

5. **Monitor HF dashboard.** Alert when HF approaches `minHealthFactor + 0.05` so a keeper has time to call `tick` for proactive deleverage.
6. **Monitor price-feed staleness.** Vault reverts on any `_getPrice()` read older than 1 hour. The Sodax-controlled feed should have a publish SLA well below this.
7. **Document the LTV ceiling** for users: `effective_max_LTV = liqThreshold / minHealthFactor`. With production config (eMode 1, minHF 1.10) this is ~88%.

### Configuration choices for production launch

- Keep `slippageTolerance = 100` (1%). Empirically generous.
- Keep `minHealthFactor = 1.10`. Allows reaching 85% target with a 9% buffer to liquidation.
- Keep `targetLTV = 8500`, `ltvTolerance = 300`. Band [82%, 88%] is bounded by both `minHF` ceiling (88.2%) and AAVE max LTV (95%).

