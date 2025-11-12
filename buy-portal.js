"use strict";

const { VersionedTransaction, Connection, Keypair } = require("@solana/web3.js");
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
  console.log("Usage: node buy-portal.js <amount> [mint_pubkey] [--tokens]");
  console.log("Examples:");
  console.log("  node buy-portal.js 0.1 4etyUX7Jzh7VNdrDJx6YRGtyuKnFWTFw9HW9EfqcgL5a        # amount in SOL");
  console.log("  node buy-portal.js 1000 4etyUX7Jzh7VNdrDJx6YRGtyuKnFWTFw9HW9EfqcgL5a --tokens  # amount in tokens");
}

(async () => {
  const [, , amountArg, mintArg, ...rest] = process.argv;
  if (!amountArg) {
    usage();
    process.exit(1);
  }

  const amountNum = Number(amountArg);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    throw new Error("<amount> must be a positive number");
  }

  const denominatedInTokens = rest.includes("--tokens");
  const denominatedInSol = !denominatedInTokens;

  const mint = mintArg || "4etyUX7Jzh7VNdrDJx6YRGtyuKnFWTFw9HW9EfqcgL5a";
  const rpcUrl = (process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com").trim();
  const connection = new Connection(rpcUrl, "confirmed");
  const wallet = getWalletFromEnv();

  const slippagePct = Number(process.env.PUMP_PORTAL_SLIPPAGE ?? 10);
  const priorityFeeSol = Number(process.env.PUMP_PORTAL_PRIORITY_FEE ?? 0.00001);
  const pool = (process.env.PUMP_PORTAL_POOL || "auto").trim();

  console.log("RPC:", rpcUrl);
  console.log("Buyer:", wallet.publicKey.toBase58());
  console.log("Mint:", mint);
  console.log("Amount:", amountNum, denominatedInSol ? "(SOL)" : "(tokens)");
  console.log("Slippage %:", slippagePct, "Priority fee:", priorityFeeSol, "Pool:", pool);

  const body = {
    publicKey: wallet.publicKey.toBase58(),
    action: "buy",
    mint: mint,
    denominatedInSol: String(denominatedInSol),
    amount: amountNum,
    slippage: slippagePct,
    priorityFee: priorityFeeSol,
    pool: pool,
  };

  const resp = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (resp.status === 200) {
    const data = new Uint8Array(await resp.arrayBuffer());
    const tx = VersionedTransaction.deserialize(data);
    tx.sign([wallet]);
    const sig = await connection.sendTransaction(tx, { skipPreflight: false });
    await connection.confirmTransaction({
      signature: sig,
    }, 'confirmed');
    console.log("Buy tx confirmed");
    console.log("Buy tx signature:", sig);
    console.log("Explorer:", `https://solscan.io/tx/${sig}`);
  } else {
    const errText = await resp.text().catch(() => resp.statusText);
    console.error("Failed to generate transaction:", resp.status, errText);
    process.exit(1);
  }
})().catch((err) => {
  console.error("Buy failed:", err?.message || err);
  process.exit(1);
});


