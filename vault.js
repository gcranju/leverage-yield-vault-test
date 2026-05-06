#!/usr/bin/env node
/**
 * Sequential smoke-test CLI for LeverageYieldVault on Sonic.
 *
 * Reads VAULT_PROXY, SONIC_RPC, PRIVATE_KEY from .env.
 * Each subcommand maps to one step in the smoke-test plan.
 *
 * Usage:
 *   node vault.js help
 *   node vault.js status
 *   node vault.js approve 0.02
 *   node vault.js deposit 0.02
 *   node vault.js tick
 *   node vault.js withdraw 0.001
 *   ...
 */

const { ethers } = require("ethers");
require("dotenv").config();

const VAULT_ABI = [
  // ERC4626 / ERC20
  "function asset() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function withdraw(uint256 assets, address receiver, address owner) returns (uint256)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
  "function previewDeposit(uint256 assets) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function previewWithdraw(uint256 assets) view returns (uint256)",
  "function maxWithdraw(address owner) view returns (uint256)",
  "function convertToShares(uint256 assets) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  // Vault-specific reads
  "function borrowToken() view returns (address)",
  "function pool() view returns (address)",
  "function priceFeed() view returns (address)",
  "function aaveOracle() view returns (address)",
  "function intents() view returns (address)",
  "function solver() view returns (address)",
  "function leverageHook() view returns (address)",
  "function deleverageHook() view returns (address)",
  "function owner() view returns (address)",
  "function targetLTV() view returns (uint256)",
  "function ltvTolerance() view returns (uint256)",
  "function eModeCategory() view returns (uint8)",
  "function minHealthFactor() view returns (uint256)",
  "function slippageTolerance() view returns (uint256)",
  "function maxBorrowRate() view returns (uint256)",
  "function getCurrentLTV() view returns (uint256)",
  "function getHealthFactor() view returns (uint256)",
  "function getPositionDetails() view returns (uint256 collateral, uint256 debt, uint256 ltv, uint256 healthFactor, uint256 idleAsset)",
  // State changers
  "function tick()",
  "function setSolver(address)",
  "function setTargetLTV(uint256)",
  "function setLTVTolerance(uint256)",
  "function setSlippageTolerance(uint256)",
  "function setMinHealthFactor(uint256)",
  "function pause()",
  "function unpause(uint256)",
  // Events
  "event Leveraged(uint256 borrowAmount, uint256 expectedAssetAmount)",
  "event Deleveraged(uint256 assetAmountWithdrawn, uint256 borrowRepayAmount)",
  "event Rebalanced(uint256 currentLTV, uint256 targetLTV)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

// ─── Cross-chain ABIs ────────────────────────────────────────────────────

const SPOKE_ASSET_MANAGER_ABI = [
  "function transfer(address token, bytes to, uint256 amount, bytes data) payable",
  "function connection() view returns (address)",
  "function hubChainId() view returns (uint256)",
];

const CONNECTION_ABI = [
  "function sendMessage(uint256 dstChainId, bytes dstAddress, bytes payload) payable",
  "function chainId() view returns (uint256)",
];

const VAULT_TOKEN_ABI = [
  "function deposit(address token, uint256 amount) external",
  "function withdraw(address token, uint256 amount) external",
];

const HUB_ASSET_MANAGER_ABI = [
  "function transfer(address token, bytes to, uint256 amount, bytes data) payable",
];

const WALLET_FACTORY_ABI = [
  "function getDeployedAddress(uint256 chainId, bytes user) view returns (address)",
];

const DEAD_ADDR = "0x000000000000000000000000000000000000dEaD";
const MAX_UINT = (1n << 256n) - 1n;

// ─── helpers ─────────────────────────────────────────────────────────────

function fmt(value, decimals = 18, digits = 6) {
  if (value === undefined || value === null) return "—";
  const s = ethers.formatUnits(value, decimals);
  const [int, frac = ""] = s.split(".");
  return `${int}.${frac.slice(0, digits).padEnd(digits, "0")}`;
}

function bps(value) {
  return `${(Number(value) / 100).toFixed(2)}% (${value} bps)`;
}

function hf(value) {
  if (value >= MAX_UINT - 1n) return "∞ (no debt)";
  return ethers.formatUnits(value, 18);
}

async function loadCtx() {
  const env = process.env;
  if (!env.PRIVATE_KEY) throw new Error("PRIVATE_KEY missing in .env");
  if (!env.SONIC_RPC) throw new Error("SONIC_RPC missing in .env");
  if (!env.VAULT_PROXY) throw new Error("VAULT_PROXY missing in .env");

  const provider = new ethers.JsonRpcProvider(env.SONIC_RPC);
  const signer = new ethers.Wallet(env.PRIVATE_KEY, provider);
  const vault = new ethers.Contract(env.VAULT_PROXY, VAULT_ABI, signer);
  const assetAddr = await vault.asset();
  const asset = new ethers.Contract(assetAddr, ERC20_ABI, signer);

  // Spoke (Arbitrum) — provider for reads, signer for cross-chain transactions.
  let spokeProvider, spokeSigner, spokeWeeth;
  if (env.SPOKE_RPC) {
    spokeProvider = new ethers.JsonRpcProvider(env.SPOKE_RPC);
    spokeSigner = new ethers.Wallet(env.PRIVATE_KEY, spokeProvider);
    if (env.SPOKE_WEETH) {
      spokeWeeth = new ethers.Contract(env.SPOKE_WEETH, ERC20_ABI, spokeProvider);
    }
  }

  return {
    provider, signer, vault, asset, assetAddr,
    spokeProvider, spokeSigner, spokeWeeth,
    env,
  };
}

// ─── Cross-chain hook-data builders ──────────────────────────────────────

function encodeWalletCalls(calls) {
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(address addr, uint256 value, bytes data)[]"],
    [calls],
  );
}

function buildDepositHookData({ assetToken, sodaWeeth, leverageVault, amount, receiver }) {
  const erc20 = new ethers.Interface(ERC20_ABI);
  const vaultToken = new ethers.Interface(VAULT_TOKEN_ABI);
  const levVault = new ethers.Interface(VAULT_ABI);
  return encodeWalletCalls([
    { addr: assetToken,    value: 0n, data: erc20.encodeFunctionData("approve", [sodaWeeth, amount]) },
    { addr: sodaWeeth,     value: 0n, data: vaultToken.encodeFunctionData("deposit", [assetToken, amount]) },
    { addr: sodaWeeth,     value: 0n, data: erc20.encodeFunctionData("approve", [leverageVault, amount]) },
    { addr: leverageVault, value: 0n, data: levVault.encodeFunctionData("deposit", [amount, receiver]) },
  ]);
}

function buildWithdrawHookData({ assetToken, sodaWeeth, leverageVault, hubAssetManager, withdrawAmount, hubWallet, userOnSpoke }) {
  const erc20 = new ethers.Interface(ERC20_ABI);
  const vaultToken = new ethers.Interface(VAULT_TOKEN_ABI);
  const levVault = new ethers.Interface(VAULT_ABI);
  const hubAM = new ethers.Interface(HUB_ASSET_MANAGER_ABI);
  return encodeWalletCalls([
    { addr: leverageVault,  value: 0n, data: levVault.encodeFunctionData("withdraw", [withdrawAmount, hubWallet, hubWallet]) },
    { addr: sodaWeeth,      value: 0n, data: vaultToken.encodeFunctionData("withdraw", [assetToken, withdrawAmount]) },
    { addr: assetToken,     value: 0n, data: erc20.encodeFunctionData("approve", [hubAssetManager, withdrawAmount]) },
    { addr: hubAssetManager,value: 0n, data: hubAM.encodeFunctionData("transfer", [assetToken, userOnSpoke, withdrawAmount, "0x"]) },
  ]);
}

function decodeCalls(hookData) {
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
    ["tuple(address addr, uint256 value, bytes data)[]"],
    hookData,
  );
  const ifaces = [
    new ethers.Interface(ERC20_ABI),
    new ethers.Interface(VAULT_TOKEN_ABI),
    new ethers.Interface(VAULT_ABI),
    new ethers.Interface(HUB_ASSET_MANAGER_ABI),
  ];
  for (let i = 0; i < decoded[0].length; i++) {
    const call = decoded[0][i];
    let parsed = null;
    for (const iface of ifaces) {
      try {
        const r = iface.parseTransaction({ data: call.data });
        if (r) { parsed = r; break; }
      } catch {}
    }
    const tail = parsed
      ? `${parsed.name}(${parsed.args.map(a => a.toString()).join(", ")})`
      : `calldata: ${call.data.slice(0, 18)}...`;
    console.log(`  [${i + 1}] ${call.addr} → ${tail}`);
  }
}

async function resolveHubWallet({ env, provider, signer }) {
  if (!env.WALLET_FACTORY) throw new Error("WALLET_FACTORY missing in .env");
  if (!env.SPOKE_CHAIN_ID) throw new Error("SPOKE_CHAIN_ID missing in .env");
  const factory = new ethers.Contract(env.WALLET_FACTORY, WALLET_FACTORY_ABI, provider);
  const userPacked = ethers.solidityPacked(["address"], [signer.address]);
  return await factory.getDeployedAddress(BigInt(env.SPOKE_CHAIN_ID), userPacked);
}

async function submitToRelay(txHash, spokeChainId) {
  const { execSync } = require("child_process");
  const path = require("path");
  const script = path.join(__dirname, "relay.sh");
  const cmd = `bash "${script}" ${txHash} ${spokeChainId}`;
  console.log(`\n→ submitting to relay`);
  try {
    console.log(execSync(cmd, { encoding: "utf-8" }));
  } catch (err) {
    console.error(`relay submit failed: ${err.message}`);
  }
}

async function logTx(label, txPromise) {
  const tx = await txPromise;
  console.log(`${label} tx: ${tx.hash}`);
  const r = await tx.wait();
  console.log(`  block ${r.blockNumber}, gas used ${r.gasUsed.toString()}`);
  return r;
}

function parseAmount(arg) {
  if (!arg) throw new Error("amount argument required");
  return ethers.parseEther(arg);
}

// ─── commands ────────────────────────────────────────────────────────────

async function cmdStatus({ vault, signer, asset, assetAddr, spokeWeeth }) {
  const [
    pos,
    target, tol, slip, minHF, maxRate, eMode,
    name, sym, totSup, totAst,
    sodaBal, vaultShares,
    deadShares,
    solver, owner,
    leverageHook, deleverageHook,
    spokeBal,
  ] = await Promise.all([
    vault.getPositionDetails(),
    vault.targetLTV(),
    vault.ltvTolerance(),
    vault.slippageTolerance(),
    vault.minHealthFactor(),
    vault.maxBorrowRate(),
    vault.eModeCategory(),
    vault.name(),
    vault.symbol(),
    vault.totalSupply(),
    vault.totalAssets(),
    asset.balanceOf(signer.address),
    vault.balanceOf(signer.address),
    vault.balanceOf(DEAD_ADDR),
    vault.solver(),
    vault.owner(),
    vault.leverageHook(),
    vault.deleverageHook(),
    spokeWeeth ? spokeWeeth.balanceOf(signer.address).catch(() => null) : Promise.resolve(null),
  ]);

  console.log("─── Wallet ───");
  console.log(`  signer:           ${signer.address}`);
  if (spokeBal !== null) {
    console.log(`  Arbitrum weETH:   ${fmt(spokeBal)}`);
  }
  console.log(`  Sonic sodaWEETH:  ${fmt(sodaBal)}`);
  console.log(`  vault shares:     ${fmt(vaultShares)} ${sym}`);
  console.log();
  console.log("─── Vault config ───");
  console.log(`  name/symbol:      ${name} / ${sym}`);
  console.log(`  asset:            ${assetAddr}`);
  console.log(`  owner:            ${owner}`);
  console.log(`  solver:           ${solver}`);
  console.log(`  leverageHook:     ${leverageHook}`);
  console.log(`  deleverageHook:   ${deleverageHook}`);
  console.log(`  eModeCategory:    ${eMode}`);
  console.log(`  targetLTV:        ${bps(target)}`);
  console.log(`  ltvTolerance:     ${bps(tol)}`);
  console.log(`  slippageTolerance:${bps(slip)}`);
  console.log(`  minHealthFactor:  ${ethers.formatUnits(minHF, 18)}`);
  console.log(`  maxBorrowRate:    ${maxRate.toString()} (ray)`);
  console.log();
  console.log("─── Vault state ───");
  console.log(`  totalAssets:      ${fmt(totAst)} sodaWEETH`);
  console.log(`  totalSupply:      ${fmt(totSup)} ${sym}`);
  console.log(`  DEAD shares:      ${deadShares.toString()} (locked)`);
  console.log();
  console.log("─── Position ───");
  console.log(`  collateral:       ${fmt(pos.collateral)} sodaWEETH`);
  console.log(`  debt:             ${fmt(pos.debt)} sodaETH`);
  console.log(`  idle asset:       ${fmt(pos.idleAsset)} sodaWEETH`);
  console.log(`  LTV:              ${bps(pos.ltv)}`);
  console.log(`  health factor:    ${hf(pos.healthFactor)}`);
}

async function cmdPosition({ vault }) {
  const pos = await vault.getPositionDetails();
  console.log(`collateral:    ${fmt(pos.collateral)}`);
  console.log(`debt:          ${fmt(pos.debt)}`);
  console.log(`LTV:           ${bps(pos.ltv)}`);
  console.log(`healthFactor:  ${hf(pos.healthFactor)}`);
  console.log(`idleAsset:     ${fmt(pos.idleAsset)}`);
}

async function cmdApprove({ asset, signer, vault }, args) {
  const amount = parseAmount(args[0]);
  console.log(`Approving ${fmt(amount)} sodaWEETH to vault ${vault.target}...`);
  await logTx("approve", asset.approve(vault.target, amount));
  const allow = await asset.allowance(signer.address, vault.target);
  console.log(`new allowance: ${fmt(allow)}`);
}

async function cmdDeposit({ vault, asset, signer }, args) {
  const amount = parseAmount(args[0]);
  const allow = await asset.allowance(signer.address, vault.target);
  if (allow < amount) {
    throw new Error(`allowance ${fmt(allow)} < deposit ${fmt(amount)}. Run \`approve ${args[0]}\` first.`);
  }
  const expectedShares = await vault.previewDeposit(amount);
  console.log(`Deposit ${fmt(amount)} sodaWEETH → expected ${fmt(expectedShares)} shares`);
  await logTx("deposit", vault.deposit(amount, signer.address));
  const newShares = await vault.balanceOf(signer.address);
  console.log(`shares now: ${fmt(newShares)}`);
}

async function cmdWithdraw({ vault, signer }, args) {
  const amount = parseAmount(args[0]);
  const max = await vault.maxWithdraw(signer.address);
  console.log(`maxWithdraw: ${fmt(max)}`);
  if (amount > max) throw new Error(`withdraw ${fmt(amount)} > max ${fmt(max)}`);
  await logTx("withdraw", vault.withdraw(amount, signer.address, signer.address));
}

async function cmdWithdrawMax({ vault, signer }) {
  const max = await vault.maxWithdraw(signer.address);
  if (max === 0n) {
    console.log("maxWithdraw is 0 — nothing to withdraw, or HF blocks.");
    return;
  }
  console.log(`Withdrawing maxWithdraw = ${fmt(max)}`);
  await logTx("withdraw", vault.withdraw(max, signer.address, signer.address));
}

async function cmdMaxWithdraw(ctx, args) {
  const { vault, signer, provider } = ctx;
  // Optional: --hub flag to query hub wallet instead of the signer.
  let target = signer.address;
  if (args.includes("--hub")) {
    target = await resolveHubWallet(ctx);
  }

  // Per-target max (already clamped against owner's share value)
  const max = await vault.maxWithdraw(target);
  console.log(`maxWithdraw(${target})\n  = ${fmt(max)} sodaWEETH\n`);

  // Vault-wide capacity (replicates the surplus math from maxWithdraw, sans the per-owner clamp)
  const POOL_ABI = ["function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)"];
  const ORACLE_ABI = ["function getAssetPrice(address) view returns (uint256)"];
  const [poolAddr, oracleAddr, assetAddr, minHF, totalAssets] = await Promise.all([
    vault.pool(),
    vault.aaveOracle(),
    vault.asset(),
    vault.minHealthFactor(),
    vault.totalAssets(),
  ]);
  const pool = new ethers.Contract(poolAddr, POOL_ABI, provider);
  const oracle = new ethers.Contract(oracleAddr, ORACLE_ABI, provider);
  const [totalCollBase, totalDebtBase, , liqThreshold] = await pool.getUserAccountData(vault.target);
  const assetPrice = await oracle.getAssetPrice(assetAddr);

  const MAX_BPS = 10000n;
  let surplusInAsset = 0n;
  if (totalDebtBase > 0n) {
    const minCollUSD = (totalDebtBase * minHF * MAX_BPS) / (liqThreshold * 10n ** 18n);
    if (totalCollBase > minCollUSD) {
      const surplusUSD = totalCollBase - minCollUSD;
      surplusInAsset = (surplusUSD * 10n ** 18n) / assetPrice;
    }
  } else {
    // No debt: full collateral is free
    surplusInAsset = (totalCollBase * 10n ** 18n) / assetPrice;
  }

  const lockedInLeverage = totalAssets > surplusInAsset ? totalAssets - surplusInAsset : 0n;

  console.log("─── Vault-wide capacity ───");
  console.log(`  totalAssets (share value):    ${fmt(totalAssets)} sodaWEETH`);
  console.log(`  free surplus (at minHF=${ethers.formatUnits(minHF, 18)}): ${fmt(surplusInAsset)} sodaWEETH`);
  console.log(`  locked behind leverage:       ${fmt(lockedInLeverage)} sodaWEETH`);
  console.log();
  console.log(`  Anyone holding ≤ ${fmt(surplusInAsset)} sodaWEETH worth of shares can withdraw without`);
  console.log(`  triggering deleverage. Beyond that requires \`set-target-ltv\` lower → \`tick\`.`);
}

async function cmdRedeem({ vault, signer }, args) {
  if (!args[0]) throw new Error("redeem <shares> required (raw share units)");
  const shares = BigInt(args[0]);
  const expected = await vault.previewRedeem(shares);
  console.log(`Redeem ${shares} shares → expected ${fmt(expected)} assets`);
  await logTx("redeem", vault.redeem(shares, signer.address, signer.address));
}

async function cmdTick({ vault }) {
  const before = await vault.getPositionDetails();
  console.log(`LTV before: ${bps(before.ltv)}, target: ${bps(await vault.targetLTV())}`);
  const r = await logTx("tick", vault.tick());

  // Decode events; track whether an intent was actually created.
  let intentCreated = false;
  for (const log of r.logs) {
    try {
      const parsed = vault.interface.parseLog(log);
      if (!parsed) continue;
      if (parsed.name === "Leveraged") {
        intentCreated = true;
        console.log(`  Leveraged: borrow=${fmt(parsed.args[0])}, expectedOut=${fmt(parsed.args[1])}`);
      } else if (parsed.name === "Deleveraged") {
        intentCreated = true;
        console.log(`  Deleveraged: assetWithdrawn=${fmt(parsed.args[0])}, repay=${fmt(parsed.args[1])}`);
      } else if (parsed.name === "Rebalanced") {
        console.log(`  Rebalanced: ltv=${bps(parsed.args[0])}, target=${bps(parsed.args[1])}`);
      }
    } catch (_) { /* not our event */ }
  }

  if (!intentCreated) {
    console.log("\n(No intent created — LTV inside tolerance band or pre-checks failed)");
    return;
  }

  // Notify solver via local solver.sh wrapper around the Sodax API.
  console.log("\n→ submitting tx hash to solver...");
  try {
    const { execSync } = require("child_process");
    const path = require("path");
    const script = path.join(__dirname, "solver.sh");
    const out = execSync(`bash "${script}" ${r.hash}`, { encoding: "utf-8" });
    console.log(out.trim());
  } catch (err) {
    console.error(`solver submit failed: ${err.message}`);
  }
  console.log("\n(Poll `node vault.js position` until LTV moves)");
}

async function cmdSetSolver({ vault }, args) {
  if (!args[0]) throw new Error("set-solver <address> required");
  await logTx("setSolver", vault.setSolver(args[0]));
}

async function cmdSetTargetLTV({ vault }, args) {
  if (!args[0]) throw new Error("set-target-ltv <bps> required (e.g. 8500)");
  await logTx("setTargetLTV", vault.setTargetLTV(BigInt(args[0])));
}

async function cmdSetTolerance({ vault }, args) {
  if (!args[0]) throw new Error("set-tolerance <bps> required");
  await logTx("setLTVTolerance", vault.setLTVTolerance(BigInt(args[0])));
}

async function cmdSetSlippage({ vault }, args) {
  if (!args[0]) throw new Error("set-slippage <bps> required (max 1000)");
  await logTx("setSlippageTolerance", vault.setSlippageTolerance(BigInt(args[0])));
}

async function cmdSetMinHF({ vault }, args) {
  if (!args[0]) throw new Error("set-min-hf <wad> required (e.g. 1.10 → 1100000000000000000, must be ≥ 1e18)");
  // Accept either a decimal (e.g. "1.1") or raw wei integer.
  const arg = args[0];
  const wad = arg.includes(".") ? ethers.parseEther(arg) : BigInt(arg);
  console.log(`Setting minHealthFactor to ${ethers.formatUnits(wad, 18)}`);
  await logTx("setMinHealthFactor", vault.setMinHealthFactor(wad));
}

async function cmdPause({ vault }) {
  await logTx("pause", vault.pause());
}

async function cmdUnpause({ vault }, args) {
  if (!args[0]) throw new Error("unpause <maxBorrowRateBPS> required (1-2000)");
  await logTx("unpause", vault.unpause(BigInt(args[0])));
}

// ─── Cross-chain commands ────────────────────────────────────────────────

async function cmdHubWallet(ctx) {
  const hub = await resolveHubWallet(ctx);
  console.log(`signer:     ${ctx.signer.address}`);
  console.log(`hub wallet: ${hub}`);
}

async function cmdXDeposit(ctx, args) {
  const { env, signer, provider, spokeSigner, spokeProvider } = ctx;
  if (!spokeSigner) throw new Error("SPOKE_RPC missing in .env — need spoke chain access");
  if (!env.SPOKE_ASSET_MANAGER) throw new Error("SPOKE_ASSET_MANAGER missing in .env");
  if (!env.SPOKE_WEETH) throw new Error("SPOKE_WEETH missing in .env");
  if (!env.SONIC_WEETH || !env.HUB_ASSET_TOKEN || !env.SPOKE_CHAIN_ID)
    throw new Error("SONIC_WEETH / HUB_ASSET_TOKEN / SPOKE_CHAIN_ID missing in .env");
  const amount = parseAmount(args[0]);
  const execute = args.includes("--execute");

  const hubWallet = await resolveHubWallet(ctx);
  console.log(`Mode:        ${execute ? "EXECUTE" : "DRY-RUN"}`);
  console.log(`User:        ${signer.address}`);
  console.log(`Hub wallet:  ${hubWallet}`);
  console.log(`Amount:      ${fmt(amount)} weETH`);
  console.log();

  console.log("=== Hook calls (executed by hub wallet on Sonic) ===");
  const hookData = buildDepositHookData({
    assetToken: env.HUB_ASSET_TOKEN,
    sodaWeeth: env.SONIC_WEETH,
    leverageVault: env.VAULT_PROXY,
    amount,
    receiver: hubWallet,
  });
  decodeCalls(hookData);
  console.log();

  // Pre-flight on spoke
  const spokeWeeth = new ethers.Contract(env.SPOKE_WEETH, ERC20_ABI, spokeSigner);
  const [spokeBal, spokeAllow] = await Promise.all([
    spokeWeeth.balanceOf(signer.address),
    spokeWeeth.allowance(signer.address, env.SPOKE_ASSET_MANAGER),
  ]);
  console.log("=== Pre-flight on spoke ===");
  console.log(`  weETH balance:   ${fmt(spokeBal)}`);
  console.log(`  allowance to AM: ${fmt(spokeAllow)}`);
  console.log(`  needed:          ${fmt(amount)}`);
  if (spokeBal < amount) console.log("  ⚠️  insufficient balance");
  if (spokeAllow < amount) console.log("  ⚠️  needs approval (handled below if --execute)");
  console.log();

  if (!execute) {
    console.log("Dry-run only. Re-run with `--execute` to broadcast.");
    return;
  }

  if (spokeAllow < amount) {
    console.log("Approving SpokeAssetManager...");
    await logTx("approve", spokeWeeth.approve(env.SPOKE_ASSET_MANAGER, amount));
  }

  const spokeAM = new ethers.Contract(env.SPOKE_ASSET_MANAGER, SPOKE_ASSET_MANAGER_ABI, spokeSigner);
  const hubWalletPacked = ethers.solidityPacked(["address"], [hubWallet]);

  console.log("Calling SpokeAssetManager.transfer()...");
  const r = await logTx(
    "transfer",
    spokeAM.transfer(env.SPOKE_WEETH, hubWalletPacked, amount, hookData),
  );

  await submitToRelay(r.hash, env.SPOKE_CHAIN_ID);
}

async function cmdXWithdraw(ctx, args) {
  const { env, signer, vault, spokeSigner } = ctx;
  if (!spokeSigner) throw new Error("SPOKE_RPC missing in .env — need spoke chain access");
  if (!env.SPOKE_ASSET_MANAGER) throw new Error("SPOKE_ASSET_MANAGER missing in .env");
  if (!env.HUB_ASSET_TOKEN || !env.HUB_ASSET_MANAGER || !env.SONIC_WEETH || !env.HUB_CHAIN_ID || !env.SPOKE_CHAIN_ID)
    throw new Error("HUB_ASSET_TOKEN / HUB_ASSET_MANAGER / SONIC_WEETH / HUB_CHAIN_ID / SPOKE_CHAIN_ID missing in .env");
  const amount = parseAmount(args[0]); // sodaWEETH amount the hub wallet will withdraw
  const execute = args.includes("--execute");

  const hubWallet = await resolveHubWallet(ctx);
  console.log(`Mode:        ${execute ? "EXECUTE" : "DRY-RUN"}`);
  console.log(`User:        ${signer.address}`);
  console.log(`Hub wallet:  ${hubWallet}`);
  console.log(`Amount:      ${fmt(amount)} sodaWEETH (to be withdrawn from vault)`);
  console.log();

  // Sanity-check what hub wallet can actually withdraw synchronously
  const [shares, previewShares, maxSync] = await Promise.all([
    vault.balanceOf(hubWallet),
    vault.previewWithdraw(amount),
    vault.maxWithdraw(hubWallet),
  ]);
  console.log("=== Hub wallet vault state ===");
  console.log(`  shares:          ${fmt(shares)}`);
  console.log(`  shares to burn:  ${fmt(previewShares)} (for ${fmt(amount)} assets)`);
  console.log(`  maxWithdraw:     ${fmt(maxSync)}`);
  if (amount > maxSync) {
    console.log(`  ⚠️  exceeds maxWithdraw; trigger deleverage via \`tick\` and try again`);
    if (!execute) return;
  }
  console.log();

  console.log("=== Hook calls (executed by hub wallet on Sonic) ===");
  const userOnSpoke = ethers.solidityPacked(["address"], [signer.address]);
  const hookData = buildWithdrawHookData({
    assetToken: env.HUB_ASSET_TOKEN,
    sodaWeeth: env.SONIC_WEETH,
    leverageVault: env.VAULT_PROXY,
    hubAssetManager: env.HUB_ASSET_MANAGER,
    withdrawAmount: amount,
    hubWallet,
    userOnSpoke,
  });
  decodeCalls(hookData);
  console.log();

  if (!execute) {
    console.log("Dry-run only. Re-run with `--execute` to broadcast.");
    return;
  }

  // Spoke chain: send via Connection.sendMessage
  const spokeAM = new ethers.Contract(env.SPOKE_ASSET_MANAGER, SPOKE_ASSET_MANAGER_ABI, spokeSigner);
  const connectionAddr = await spokeAM.connection();
  const connection = new ethers.Contract(connectionAddr, CONNECTION_ABI, spokeSigner);
  const hubWalletPacked = ethers.solidityPacked(["address"], [hubWallet]);

  console.log(`Calling Connection(${connectionAddr}).sendMessage()...`);
  const r = await logTx(
    "sendMessage",
    connection.sendMessage(BigInt(env.HUB_CHAIN_ID), hubWalletPacked, hookData),
  );

  await submitToRelay(r.hash, env.SPOKE_CHAIN_ID);
}

async function cmdLogs({ vault, provider }, args) {
  const fromBlock = args[0] ? Number(args[0]) : (await provider.getBlockNumber()) - 1000;
  const filter = { address: vault.target, fromBlock, toBlock: "latest" };
  const logs = await provider.getLogs(filter);
  for (const log of logs) {
    try {
      const parsed = vault.interface.parseLog(log);
      if (!parsed) continue;
      console.log(`block ${log.blockNumber}: ${parsed.name}(${parsed.args.map(a => a.toString()).join(", ")})`);
    } catch (_) { /* skip non-vault events */ }
  }
}

function help() {
  console.log(`
  vault CLI — sequential smoke-test for LeverageYieldVault on Sonic.

  Reads VAULT_PROXY, SONIC_RPC, PRIVATE_KEY from .env.

  USAGE
    node vault.js <command> [args]

  READ-ONLY
    status                          full vault + wallet snapshot
    position                        position only (collateral, debt, LTV, HF)
    logs [fromBlock]                vault events since fromBlock (default: last 1000)

  ASSET / SHARE FLOW
    approve <amount>                approve <amount> sodaWEETH to vault (e.g. 0.02)
    deposit <amount>                deposit sodaWEETH; auto-checks allowance
    max-withdraw [--hub]            print maxWithdraw for signer (or hub wallet with --hub)
    withdraw <amount>               withdraw exact <amount> sodaWEETH
    withdraw-max                    withdraw maxWithdraw
    redeem <shares>                 redeem raw share units (no decimals scaling)

  REBALANCE
    tick                            call tick(); decodes Leveraged / Deleveraged events

  CROSS-CHAIN (Arbitrum spoke ↔ Sonic hub)
    hub-wallet                      print resolved hub wallet address for signer
    xdeposit <amount> [--execute]   bridge weETH from spoke and deposit into vault via hub wallet
    xwithdraw <amount> [--execute]  withdraw sodaWEETH from vault and bridge back to spoke

  OWNER ACTIONS
    set-solver <addr>               update solver
    set-target-ltv <bps>            change target LTV (validated against pool max)
    set-tolerance <bps>             change LTV tolerance band
    set-slippage <bps>              change swap slippage tolerance (max 1000)
    set-min-hf <wad>                change minHealthFactor (e.g. 1.10 or 1100000000000000000; must be >= 1e18)
    pause                           zero maxBorrowRate (blocks leverage-up)
    unpause <bps>                   restore maxBorrowRate (1-2000 BPS)

  EXAMPLES (cross-chain flow)
    node vault.js status
    node vault.js xdeposit 0.02              # dry-run: encode + show hook calls
    node vault.js xdeposit 0.02 --execute    # broadcast bridge tx + relay submit
    # wait for relay, then:
    node vault.js status                     # confirm hub wallet has shares
    node vault.js tick                       # leverage up
    node vault.js xwithdraw 0.01 --execute   # bridge back to Arbitrum

  EXAMPLES (Sonic-direct, if you already hold sodaWEETH on hub)
    node vault.js approve 0.02
    node vault.js deposit 0.02
    node vault.js tick
    node vault.js position
    node vault.js withdraw 0.001
    node vault.js set-target-ltv 5000        # forces deleverage on next tick
    node vault.js tick
`);
}

// ─── dispatcher ──────────────────────────────────────────────────────────

const COMMANDS = {
  help, "--help": help, "-h": help,
  status: cmdStatus,
  position: cmdPosition,
  approve: cmdApprove,
  deposit: cmdDeposit,
  withdraw: cmdWithdraw,
  "withdraw-max": cmdWithdrawMax,
  "max-withdraw": cmdMaxWithdraw,
  maxWithdraw: cmdMaxWithdraw,
  redeem: cmdRedeem,
  tick: cmdTick,
  "set-solver": cmdSetSolver,
  "set-target-ltv": cmdSetTargetLTV,
  "set-tolerance": cmdSetTolerance,
  "set-slippage": cmdSetSlippage,
  "set-min-hf": cmdSetMinHF,
  pause: cmdPause,
  unpause: cmdUnpause,
  logs: cmdLogs,
  "hub-wallet": cmdHubWallet,
  xdeposit: cmdXDeposit,
  xwithdraw: cmdXWithdraw,
};

async function main() {
  const [, , cmd, ...args] = process.argv;
  if (!cmd || !COMMANDS[cmd]) {
    if (cmd) console.log(`Unknown command: ${cmd}\n`);
    help();
    process.exit(cmd ? 1 : 0);
  }
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    help();
    return;
  }
  const ctx = await loadCtx();
  await COMMANDS[cmd](ctx, args);
}

main().catch((err) => {
  console.error(`✗ ${err.shortMessage || err.message}`);
  if (err.info?.error?.data) console.error(`  data: ${err.info.error.data}`);
  if (err.data) console.error(`  data: ${err.data}`);
  process.exit(1);
});
