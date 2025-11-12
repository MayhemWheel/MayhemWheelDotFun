"use strict";

const { StreamflowSolana, Types, getBN } = require("@streamflow/stream");
const BN = require("bn.js");
const bs58 = require("bs58");
const { Keypair, PublicKey, Connection } = require("@solana/web3.js");
const dotenv = require("dotenv");
dotenv.config();
const rpc = process.env.SOLANA_RPC_URL || "";
const solanaClient = new StreamflowSolana.SolanaStreamClient(
  {
    clusterUrl: rpc,
    cluster: "mainnet",
  }
);

function getSenderKeypairFromEnv() {
  const secret = process.env.SOLANA_PRIVATE_KEY;
  if (!secret) {
    throw new Error("Missing SOLANA_PRIVATE_KEY env var (bs58-encoded secret key)");
  }
  let decoded;
  try {
    decoded = bs58.decode(secret);
  } catch (e) {
    throw new Error("Invalid SOLANA_PRIVATE_KEY: bs58 decode failed");
  }
  return Keypair.fromSecretKey(Uint8Array.from(decoded));
}

/**
 * Create a strict token lock (all tokens released at end of lock).
 * Required params: recipient, tokenId, totalAmount, lockSeconds
 */
async function lockTokens({
  tokenId,
  totalAmount,
  lockSeconds,
  decimals = 9,
  start = Math.floor(Date.now() / 1000),
  isNative = false,
  partner = null,
  name = "Token lock",
  onProgress,
} = {}) {
  if (typeof onProgress === "function") onProgress("building_params");
  const wallet = getSenderKeypairFromEnv();

  // Ensure correct mint for native SOL (wSOL) and avoid PDA collisions
  const NATIVE_MINT = "So11111111111111111111111111111111111111112";
  const selectedTokenId = isNative ? NATIVE_MINT : tokenId;
  const selectedDecimals = isNative ? 9 : decimals;
  const now = Math.floor(Date.now() / 1000);
  // Start shortly in the future to avoid PDA collisions
  const effectiveStart = !start || start <= now ? now + 3 : start;
  const effectiveName = `${name} ${Date.now()}`;

  /** @type {Types.ICreateStreamData} */
  const createStreamParams = {
    recipient: wallet.publicKey.toBase58(),
    tokenId: selectedTokenId,
    start: effectiveStart,
    amount: getBN(totalAmount, selectedDecimals),
    // Cliff-only lock: everything released at end time
    period: Number(lockSeconds || 1),
    cliff: effectiveStart + Number(lockSeconds || 0),
    cliffAmount: getBN(totalAmount, selectedDecimals),
    amountPerPeriod: getBN(totalAmount, selectedDecimals),
    name: "Lock",
    // Strict lock flags per isTokenLock predicate
    canTopup: false,
    automaticWithdrawal: false,
    cancelableBySender: false,
    cancelableByRecipient: false,
    transferableBySender: false,
    transferableByRecipient: false,
    withdrawalFrequency: 0,
    partner,
  };

  console.log("[CREATE STREAM PARAMS] Creating stream with params:", createStreamParams);

  if (typeof onProgress === "function") onProgress("loading_sender");

  // For native SOL (wSOL), DO NOT pass metadataPubKeys.
  // For SPL tokens, pass the mint's Metaplex metadata PDA if it exists.
  let solanaParams = { sender: wallet, isNative: Boolean(isNative) };

  console.log("[SOLANA PARAMS] isNative=", Boolean(isNative), " sender=", wallet.publicKey.toBase58());

  try {
    if (typeof onProgress === "function") onProgress("creating_stream");
    const { ixs, txId, metadataId } = await solanaClient.create(createStreamParams, solanaParams);
    console.log("[TX] Created:", txId, "metadata:", metadataId);
    if (typeof onProgress === "function") onProgress("created");
    return { success: true, txId, metadataId };
  } catch (exception) {
    if (typeof onProgress === "function") onProgress("error");
    console.error("Stream create failed:", exception);
    if (exception && exception.logs) {
      console.error("Sim logs:", exception.logs);
    }
    return { success: false, error: String(exception?.message || exception) };
  }
}

module.exports = { lockTokens };


