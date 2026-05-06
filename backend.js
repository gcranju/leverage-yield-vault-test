const { ethers } = require("ethers");
require("dotenv").config();

/**
 * Keeper backend for LeverageYieldVault.
 *
 * Polls the vault's position, checks if a rebalance is needed,
 * and calls tick() when the LTV deviates beyond tolerance.
 */

const VAULT_ABI = [
  "function tick() external",
  "function getCurrentLTV() view returns (uint256)",
  "function getHealthFactor() view returns (uint256)",
  "function targetLTV() view returns (uint256)",
  "function ltvTolerance() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function getPositionDetails() view returns (uint256 collateral, uint256 debt, uint256 ltv, uint256 healthFactor, uint256 idleAsset)",
  "event Rebalanced(uint256 currentLTV, uint256 targetLTV)",
];

const MAX_BPS = 10000n;

async function getStatus(vault) {
  const [position, targetLTV, tolerance] = await Promise.all([
    vault.getPositionDetails(),
    vault.targetLTV(),
    vault.ltvTolerance(),
  ]);

  const currentLTV = position.ltv;
  const deviation =
    currentLTV > targetLTV ? currentLTV - targetLTV : targetLTV - currentLTV;
  const needsRebalance = deviation > tolerance;

  return {
    collateral: position.collateral,
    debt: position.debt,
    currentLTV,
    healthFactor: position.healthFactor,
    idleAsset: position.idleAsset,
    targetLTV,
    tolerance,
    deviation,
    needsRebalance,
  };
}

function printStatus(status) {
  console.log("── Vault Position ──");
  console.log(
    `  Collateral:    ${ethers.formatEther(status.collateral)} weETH`
  );
  console.log(`  Debt:          ${ethers.formatEther(status.debt)} WETH`);
  console.log(`  Idle assets:   ${ethers.formatEther(status.idleAsset)} weETH`);
  console.log(
    `  Current LTV:   ${Number(status.currentLTV) / 100}% (${status.currentLTV} bps)`
  );
  console.log(
    `  Target LTV:    ${Number(status.targetLTV) / 100}% (${status.targetLTV} bps)`
  );
  console.log(
    `  Tolerance:     ${Number(status.tolerance) / 100}% (${status.tolerance} bps)`
  );
  console.log(
    `  Deviation:     ${Number(status.deviation) / 100}% (${status.deviation} bps)`
  );
  console.log(
    `  Health Factor: ${ethers.formatEther(status.healthFactor)}`
  );
  console.log(
    `  Needs rebalance: ${status.needsRebalance}`
  );
  console.log();
}

async function runOnce(vault, signer) {
  const status = getStatus(vault);
  printStatus(await status);

  const s = await status;

  if (!s.needsRebalance) {
    console.log("LTV within tolerance. No rebalance needed.");
    return false;
  }

  console.log("Rebalance needed — calling tick()...");
  try {
    const tx = await vault.connect(signer).tick();
    console.log("Tx hash:", tx.hash);
    const receipt = await tx.wait();
    console.log("Confirmed in block:", receipt.blockNumber);
    console.log("Gas used:", receipt.gasUsed.toString());

    // Submit intent to solver
    // console.log("\nSubmitting intent to solver...");
    // const solverRes = await fetch("https://api.sodax-staging.com/v1/intent/execute", {
    //   method: "POST",
    //   headers: { "Content-Type": "application/json" },
    //   body: JSON.stringify({ intent_tx_hash: tx.hash }),
    // });
    // const solverBody = await solverRes.text();
    // console.log(`Solver response (${solverRes.status}):`, solverBody);

    return true;
  } catch (err) {
    console.error("tick() failed:", err.shortMessage || err.message);
    return false;
  }
}

async function main() {
  const { PRIVATE_KEY, SONIC_RPC, VAULT_PROXY } = process.env;

  const provider = new ethers.JsonRpcProvider(SONIC_RPC);
  const signer = new ethers.Wallet(PRIVATE_KEY, provider);
  const vault = new ethers.Contract(VAULT_PROXY, VAULT_ABI, provider);

  console.log("Keeper address:", signer.address);
  console.log("Vault:", VAULT_PROXY);
  console.log();

  const mode = process.argv[2] || "once";

  if (mode === "loop") {
    const intervalSec = parseInt(process.argv[3] || "60", 10);
    console.log(`Running in loop mode (every ${intervalSec}s)\n`);

    while (true) {
      const timestamp = new Date().toISOString();
      console.log(`─── ${timestamp} ───`);
      await runOnce(vault, signer);
      console.log(`Sleeping ${intervalSec}s...\n`);
      await new Promise((r) => setTimeout(r, intervalSec * 1000));
    }
  } else {
    await runOnce(vault, signer);
  }
}

main().catch(console.error);
