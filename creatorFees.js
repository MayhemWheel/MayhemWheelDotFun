const { Connection, sendAndConfirmTransaction } = require("@solana/web3.js");
const { PumpSdk } = require("@pump-fun/pump-sdk");
const dotenv = require("dotenv");
const bs58 = require("bs58");
const { Keypair, PublicKey, Transaction } = require("@solana/web3.js");
dotenv.config();
const connection = new Connection(process.env.SOLANA_RPC_URL, "confirmed");
const sdk = new PumpSdk(connection);

function getWalletFromEnv() {
  const secret = process.env.SOLANA_PRIVATE_KEY;
  if (!secret) {
    throw new Error(
      "Missing SOLANA_PRIVATE_KEY env var (bs58-encoded secret key)"
    );
  }
  const decoded = bs58.decode(secret);
  return Keypair.fromSecretKey(Uint8Array.from(decoded));
}

async function createPumpCoinInstruction() {
  const wallet = getWalletFromEnv();
  // Generate mint keypair and use its public key in the instruction
  const mintKeypair = Keypair.generate();
  const mint = mintKeypair.publicKey;
  const creator = wallet.publicKey;
  const user = wallet.publicKey;
  const uri =
    "https://ipfs.io/ipfs/bafkreicfnmtk2myqjvd3qmx2ti2ebuoukivzptayjab2qocavmjmg53zge";

  const instruction = await sdk.createInstruction({
    mint,
    name: "test",
    symbol: "test",
    uri,
    creator,
    user,
  });

  return { instruction, mintKeypair, mint, creator, user, wallet };
}

async function main() {
  const { instruction, mintKeypair, mint, wallet } =
    await createPumpCoinInstruction();
  console.log("mint:", mint.toBase58());
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction().add(instruction);
  // Sign with both the wallet and the mint keypair (mint must be a signer)
  const sig = sendAndConfirmTransaction(connection, tx, [wallet, mintKeypair], {
    skipPreflight: false,
  });
  console.log("Created coin. Signature:", sig);
  console.log("Mint:", mint.toBase58());
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Create failed:", err?.message || err);
    process.exit(1);
  });
}

module.exports = { sdk, createPumpCoinInstruction };
