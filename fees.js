"use strict";

const { Connection, PublicKey, Keypair, Transaction, sendAndConfirmTransaction } = require("@solana/web3.js");
const { PumpSdk } = require("@pump-fun/pump-sdk");
const bs58 = require("bs58");
const dotenv = require("dotenv");
dotenv.config();

function getWalletFromEnv() {
  const secret = process.env.SOLANA_PRIVATE_KEY;
  if (!secret) {
    throw new Error("Missing SOLANA_PRIVATE_KEY env var (bs58-encoded secret key)");
  }
  const decoded = bs58.decode(secret);
  return Keypair.fromSecretKey(Uint8Array.from(decoded));
}

function usage() {
  console.log("Usage: node fees.js [user_pubkey ...]");
  console.log("- If none provided, uses SOLANA_PRIVATE_KEY public key");
}

(async () => {
  const argvUsers = process.argv.slice(2);

  const rpcUrl = (process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com").trim();
  const connection = new Connection(rpcUrl, "confirmed");
  const sdk = new PumpSdk(connection);

  const wallet = getWalletFromEnv();
  const users = argvUsers.length > 0 ? argvUsers.map((u) => new PublicKey(u)) : [wallet.publicKey];

  console.log("RPC:", rpcUrl);

  for (const user of users) {
    console.log("User:", user.toBase58());
    const total = await sdk.getCreatorVaultBalanceBothPrograms(user);
    console.log("Creator fees (lamports):", total.toString());
    const LAMPORTS_PER_SOL = 1_000_000_000;
    const solString = (Number(total) / LAMPORTS_PER_SOL).toFixed(9);
    console.log("Creator fees (SOL):", solString);
  }

  // Collection flow is intentionally skipped here; this script is read-only by default.
})().catch((err) => {
  console.error("Fees check failed:", err?.message || err);
  usage();
  process.exit(1);
});
