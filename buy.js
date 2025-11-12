"use strict";

const { Connection, PublicKey, Keypair, Transaction, LAMPORTS_PER_SOL, sendAndConfirmTransaction } = require("@solana/web3.js");
const { PumpSdk, getBuyTokenAmountFromSolAmount, getBuyTokenAmountFromSolAmountQuote } = require("@pump-fun/pump-sdk");
const BN = require("bn.js");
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
  console.log("Usage: node buy.js <sol_amount> [mint_pubkey]");
  console.log("Example: node buy.js 0.1 4etyUX7Jzh7VNdrDJx6YRGtyuKnFWTFw9HW9EfqcgL5a");
}

(async () => {
  const [, , solArg, mintArg] = process.argv;
  if (!solArg) {
    usage();
    process.exit(1);
  }

  const solAmountFloat = Number(solArg);
  if (!Number.isFinite(solAmountFloat) || solAmountFloat <= 0) {
    throw new Error("<sol_amount> must be a positive number");
  }

  const mint = new PublicKey(mintArg || "4etyUX7Jzh7VNdrDJx6YRGtyuKnFWTFw9HW9EfqcgL5a");
  const rpcUrl = (process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com").trim();
  const connection = new Connection(rpcUrl, "confirmed");
  const sdk = new PumpSdk(connection);
  const wallet = getWalletFromEnv();

  console.log("RPC:", rpcUrl);
  console.log("Buyer:", wallet.publicKey.toBase58());
  console.log("Mint:", mint.toBase58());
  console.log("SOL amount:", solAmountFloat);

  const global = await sdk.fetchGlobal();
  const { bondingCurveAccountInfo, bondingCurve, associatedUserAccountInfo } = await sdk.fetchBuyState(mint, wallet.publicKey);
  console.log("bondingCurveAccountInfo:", bondingCurveAccountInfo);
  console.log("bondingCurve:", bondingCurve);
  console.log("associatedUserAccountInfo:", associatedUserAccountInfo);
  const solAmount = new BN(solAmountFloat * 10 ** 9);
  const instructions = await sdk.buyInstructions({
    global,
    bondingCurveAccountInfo,
    bondingCurve,
    associatedUserAccountInfo,
    mint,
    user: wallet.publicKey,
    solAmount: solAmount,
    amount: getBuyTokenAmountFromSolAmount({global: global, bondingCurve: bondingCurve, amount: solAmount}),
    slippage: 1,
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction();
  for (const ix of instructions) tx.add(ix);

  const sig = await sendAndConfirmTransaction(connection, tx, [wallet], { skipPreflight: false });
  console.log("Buy tx signature:", sig);
})().catch((err) => {
  console.error("Buy failed:", err?.message || err);
  process.exit(1);
});
