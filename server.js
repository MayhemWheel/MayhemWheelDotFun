const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const {
  Connection,
  PublicKey,
  Keypair,
  LAMPORTS_PER_SOL,
  Transaction,
  sendAndConfirmTransaction,
  VersionedTransaction,
} = require("@solana/web3.js");
const { createClient } = require("@supabase/supabase-js");
const { lockTokens } = require("./lockTokens");
const {
  PumpSdk,
  OnlinePumpSdk,
  getBuyTokenAmountFromSolAmount,
} = require("@pump-fun/pump-sdk");
const bs58 = require("bs58");
const BN = require("bn.js");
const crypto = require("crypto");
require("dotenv").config();

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

// Middleware
app.use(cors());
app.use(express.json());

// Solana connection
const connection = new Connection(
  process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
  "confirmed"
);

// Pump SDK client
const pumpSdk = new OnlinePumpSdk(connection);

function getWalletFromEnv() {
  const secret = process.env.SOLANA_PRIVATE_KEY;
  if (!secret) throw new Error("Missing SOLANA_PRIVATE_KEY");
  const decoded = bs58.decode(secret);
  return Keypair.fromSecretKey(Uint8Array.from(decoded));
}

function lamportsToSolString(lamportsBN) {
  try {
    const n = new BN(lamportsBN);
    const sol = n.toString();
    const padded = sol.length > 9 ? sol : sol.padStart(10, "0");
    const whole = padded.slice(0, padded.length - 9);
    const frac = padded.slice(-9);
    return `${Number(whole)}.${frac}`.replace(/\.0+$/, ".0");
  } catch {
    const num = typeof lamportsBN === "number" ? lamportsBN : 0;
    return (num / 1_000_000_000).toFixed(9);
  }
}

async function collectAndReinvest({
  mint,
  lockSeconds = 2592000,
  minFeesSol = 0.09,
  slippage = 50,
}) {
  if (!mint) throw new Error("mint is required");

  const wallet = getWalletFromEnv();
  const user = wallet.publicKey;
  const mintPk = new PublicKey(mint);

  // Check wallet balance before attempting transactions
  const walletBalance = await connection.getBalance(user, "confirmed");
  const walletBalanceSol = walletBalance / LAMPORTS_PER_SOL;
  console.log(
    `💰 Wallet ${user.toBase58()} balance: ${walletBalanceSol.toFixed(4)} SOL`
  );

  const minBalanceForTx = 0.01 * LAMPORTS_PER_SOL; // Need at least 0.01 SOL for fees
  if (walletBalance < minBalanceForTx) {
    const errorMsg = `Insufficient SOL balance. Wallet has ${walletBalanceSol.toFixed(
      4
    )} SOL, need at least 0.01 SOL for transaction fees.`;
    console.error(`❌ ${errorMsg}`);
    throw new Error(errorMsg);
  }

  // 1) Check and collect creator fees
  const preFees = await pumpSdk.getCreatorVaultBalanceBothPrograms(user);
  const collectIxs = await pumpSdk.collectCoinCreatorFeeInstructions(user);
  let collectSig = null;
  if (collectIxs && collectIxs.length > 0) {
    const tx = new Transaction();
    for (const ix of collectIxs) tx.add(ix);
    collectSig = await sendAndConfirmTransaction(connection, tx, [wallet], {
      skipPreflight: false,
    });
    // record collect tx
    await insertTransaction({
      signature: collectSig,
      instructions: "collect_fees",
      by: user.toBase58(),
      valueSol: lamportsToSolString(
        preFees.sub(await pumpSdk.getCreatorVaultBalanceBothPrograms(user))
      ),
      programs: 1,
      status: "Success",
    });
  }
  const postFees = await pumpSdk.getCreatorVaultBalanceBothPrograms(user);
  const collectedLamports = preFees.sub(postFees);
  const thresholdLamports = new BN(Math.round(minFeesSol * LAMPORTS_PER_SOL));

  const result = {
    mint,
    preFeesLamports: preFees.toString(),
    postFeesLamports: postFees.toString(),
    collectedLamports: collectedLamports.toString(),
    collectSig,
    proceededToBuy: true,
    buySig: null,
    lock: null,
  };

  // 2) Proceed to buy via Pump Portal; spend based on collected and thresholds
  const balanceLamports = await connection.getBalance(user, "confirmed");
  const bufferLamports = Math.round(0.005 * LAMPORTS_PER_SOL);
  const maxSpend = new BN(Math.max(0, balanceLamports - bufferLamports));
  let spendBN;
  if (collectedLamports.gt(thresholdLamports)) {
    const afterThreshold = collectedLamports.sub(thresholdLamports);
    const minDelta = new BN(Math.round(0.02 * LAMPORTS_PER_SOL));
    // If delta is small, use full collected; else use collected - threshold
    if (afterThreshold.lte(minDelta)) {
      spendBN = BN.min(maxSpend, collectedLamports);
    } else {
      spendBN = BN.min(maxSpend, afterThreshold);
    }
  } else {
    spendBN = BN.min(maxSpend, collectedLamports);
  }
  if (spendBN.lte(new BN(0))) {
    return {
      ...result,
      proceededToBuy: false,
      reason: "No collected fees available to reinvest",
    };
  }

  const solAmount = spendBN;
  const buyValueSolStr = lamportsToSolString(solAmount);

  // Pump Portal trade-local transaction generation
  const portalBody = {
    publicKey: user.toBase58(),
    action: "buy",
    mint: mint,
    denominatedInSol: "true",
    amount: Number(buyValueSolStr),
    slippage: 80,
    priorityFee: 0.02,
    pool: "auto",
  };
  const portalResp = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(portalBody),
  });
  if (portalResp.status !== 200) {
    const errText = await portalResp.text().catch(() => portalResp.statusText);
    throw new Error(
      `Pump Portal tx generation failed: ${portalResp.status} ${errText}`
    );
  }
  const txBytes = new Uint8Array(await portalResp.arrayBuffer());
  const versionedTx = VersionedTransaction.deserialize(txBytes);
  versionedTx.sign([wallet]);
  const buySig = await connection.sendTransaction(versionedTx, {
    skipPreflight: false,
  });
  result.buySig = buySig;

  // record buy tx
  await insertTransaction({
    signature: buySig,
    instructions: "buy",
    by: user.toBase58(),
    valueSol: buyValueSolStr,
    programs: 1,
    status: "Success",
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await connection.confirmTransaction(
    {
      signature: buySig,
    },
    "confirmed"
  );

  // 2.5) Confirm buy via getSignatureStatuses polling, then poll for token balance to reflect
  console.log("🧾 Buy: polling signature status", buySig);
  const maxSigPolls = 20;
  const sigDelayMs = 1500;
  for (let i = 0; i < maxSigPolls; i++) {
    const { value } = await connection.getSignatureStatuses([buySig]);
    const st = value?.[0];
    console.log(
      `🧾 Buy: signature status poll ${i + 1}/${maxSigPolls}:`,
      st?.confirmationStatus,
      st?.confirmations,
      st?.err || null
    );
    if (st?.err) {
      throw new Error(
        `Buy failed with on-chain error: ${JSON.stringify(st.err)}`
      );
    }
    if (
      st &&
      (st.confirmationStatus === "confirmed" ||
        st.confirmationStatus === "finalized")
    ) {
      console.log("✅ Buy: transaction confirmed via getSignatureStatuses");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, sigDelayMs));
  }

  const maxPolls = 20;
  const delayMs = 1500;
  for (let i = 0; i < maxPolls; i++) {
    const ta = await connection.getParsedTokenAccountsByOwner(
      user,
      { mint: mintPk },
      "confirmed"
    );
    const amountRaw =
      ta?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.amount;
    console.log(`🔎 Post-buy balance poll ${i + 1}/${maxPolls}:`, amountRaw);
    if (amountRaw && amountRaw !== "0") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  // 3) Lock all purchased tokens
  console.log("🔒 Lock: starting lock flow", { mint, user: user.toBase58() });
  const parsedMint = await connection.getParsedAccountInfo(mintPk, "confirmed");
  let decimals = 6;
  try {
    const mintInfo = parsedMint?.value?.data?.parsed?.info;
    if (mintInfo && typeof mintInfo.decimals === "number")
      decimals = mintInfo.decimals;
  } catch (e) {
    console.warn(
      "🔒 Lock: error reading mint decimals, defaulting to 6",
      e?.message || e
    );
  }
  console.log("🔒 Lock: mint decimals", decimals);

  const tokenAccounts = await connection.getParsedTokenAccountsByOwner(
    user,
    { mint: mintPk },
    "confirmed"
  );
  const tokenAccountCount = tokenAccounts?.value?.length || 0;
  console.log("🔒 Lock: token accounts found", tokenAccountCount);

  const tokenAmountRaw =
    tokenAccounts?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.amount;
  console.log("🔒 Lock: tokenAmountRaw", tokenAmountRaw);
  const raw = tokenAmountRaw ? new BN(tokenAmountRaw) : new BN(0);
  const denom = new BN(10).pow(new BN(decimals));
  const tokensFloat = raw.div(denom).toNumber();
  const tokensToLock = Number((tokensFloat * 0.95).toFixed(6));
  console.log("🔒 Lock: computed token amounts", {
    raw: raw.toString(),
    decimals,
    tokensFloat,
    tokensToLock,
  });

  if (tokensToLock > 0) {
    const maxLockRetries = Number(process.env.LOCK_RETRIES || 5);
    const lockRetryDelayMs = Number(process.env.LOCK_RETRY_DELAY_MS || 2000);
    let lastError = null;
    console.log("🔒 Lock: will attempt lock with retries", {
      maxLockRetries,
      lockRetryDelayMs,
      totalAmount: tokensToLock,
      lockSeconds,
      decimals,
    });

    for (let attempt = 1; attempt <= maxLockRetries; attempt++) {
      console.log(`🔒 Lock: attempt ${attempt}/${maxLockRetries}`);
      try {
        const lockResp = await lockTokens({
          tokenId: mint,
          totalAmount: tokensToLock,
          lockSeconds,
          decimals,
          isNative: false,
          name: "Auto-lock",
        });
        console.log("🔒 Lock: lockTokens response", lockResp);
        result.lock = lockResp;

        if (lockResp && lockResp.success && lockResp.txId) {
          await insertTransaction({
            signature: lockResp.txId,
            instructions: "lock",
            by: user.toBase58(),
            valueSol: buyValueSolStr,
            programs: 1,
            status: "Success",
            metadataId: lockResp.metadataId || null,
          });
          console.log("🔒 Lock: success on attempt", attempt);
          break;
        }

        // Treat missing txId or unsuccessful response as retryable failure
        lastError = new Error(
          lockResp?.error
            ? String(lockResp.error)
            : "Lock unsuccessful without txId"
        );
      } catch (e) {
        lastError = e;
        console.error("🔒 Lock: lockTokens threw error on attempt", attempt, e);
      }

      if (attempt < maxLockRetries) {
        await new Promise((r) => setTimeout(r, lockRetryDelayMs));
      }
    }

    if (!result.lock || !result.lock.success) {
      console.error(
        "🔒 Lock: all attempts failed",
        lastError?.message || lastError
      );
      result.lock = result.lock || { success: false };
      result.lock.error = String(
        lastError?.message || lastError || "Unknown lock failure"
      );
    }
  } else {
    console.log("🔒 Lock: skipped, no tokens to lock");
    result.lock = { skipped: true, reason: "No tokens to lock" };
  }

  return result;
}

// Supabase client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// Store connected clients
const connectedClients = new Set();

// Mock data for demonstration (replace with real Solana WebSocket monitoring)
const mockActivities = [
  {
    signature: "2hZJL61b3iuauJhtT8...",
    block: 364797922,
    time: "9 secs ago",
    instructions: "transfer",
    instructionCount: 1,
    by: "HhDzqB6RfK...A2UY1mkAsE",
    value: "0.00002669",
    programs: 1,
    status: "Success",
  },
  {
    signature: "28DTzwvnrgBYTgoJk...",
    block: 364797922,
    time: "9 secs ago",
    instructions: "transfer",
    instructionCount: 2,
    by: "BURNERtPoc...RU1gDw2swL",
    value: "0.000008383",
    programs: 2,
    status: "Success",
  },
  {
    signature: "b1SxztT16KJiaEQheJ...",
    block: 364797922,
    time: "9 secs ago",
    instructions: "transfer",
    instructionCount: 14,
    by: "7rUoerMacu...q5RA9QZyu9",
    value: "1.06",
    programs: 3,
    status: "Success",
  },
  {
    signature: "9mKx8vN2pQrS3tYwE...",
    block: 364797921,
    time: "12 secs ago",
    instructions: "swap",
    instructionCount: 1,
    by: "vorishka.sol",
    value: "0.0212",
    programs: 2,
    status: "Success",
  },
  {
    signature: "4nLp7qR8sT2uVxWzA...",
    block: 364797920,
    time: "15 secs ago",
    instructions: "transfer",
    instructionCount: 1,
    by: "DeFiMaster.sol",
    value: "0.0309",
    programs: 1,
    status: "Success",
  },
  {
    signature: "7kP9mN3qS5tXwYzB...",
    block: 364797919,
    time: "18 secs ago",
    instructions: "claim",
    instructionCount: 1,
    by: "FeeCollector.sol",
    value: "0.5",
    programs: 1,
    status: "Success",
  },
];

// Helper function to get relative time
function getRelativeTime(timestamp) {
  const now = new Date();
  const txTime = new Date(timestamp);
  const diffMs = now.getTime() - txTime.getTime();
  const diffSecs = Math.floor(diffMs / 1000);

  if (diffSecs < 60) return `${diffSecs} secs ago`;
  if (diffSecs < 3600) return `${Math.floor(diffSecs / 60)} mins ago`;
  return `${Math.floor(diffSecs / 3600)} hours ago`;
}

// Function to get activities from Supabase
async function getActivities() {
  try {
    console.log("🔍 Fetching activities from Supabase...");
    const { data, error } = await supabase
      .from("mayhem_transactions")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      console.error("❌ Error fetching activities:", error);
    }

    const activities = data.map((tx) => ({
      signature: tx.signature,
      time: getRelativeTime(tx.created_at),
      instructions: tx.instructions, // Use original column
      by: tx.by_address, // Use original column
      value: tx.value_sol,
      programs: tx.programs, // Use original column
      status: tx.status,
      metadata_id: tx.metadata_id,
    }));

    return activities;
  } catch (error) {
    console.error("❌ Error in getActivities:", error);
    return mockActivities;
  }
}

async function insertTransaction({
  signature,
  instructions,
  by,
  valueSol = "0",
  programs = 1,
  status = "Success",
  metadataId = null,
  time = Math.floor(Date.now() / 1000),
}) {
  try {
    const payload = {
      signature,
      instructions,
      by_address: by, // Use original column name
      value_sol: String(valueSol),
      programs: programs, // Use original column name
      status,
      metadata_id: metadataId,
      time,
    };
    const { data, error } = await supabase
      .from("mayhem_transactions")
      .insert([payload])
      .select("*")
      .single();
    if (error) {
      console.error("Supabase insert error:", error);
      return null;
    }
    return data;
  } catch (e) {
    console.error("Supabase insert exception:", e);
    return null;
  }
}

// Helper function to get relative time
function getRelativeTime(timestamp) {
  const now = new Date();
  const txTime = new Date(timestamp);
  const diffMs = now - txTime;
  const diffSecs = Math.floor(diffMs / 1000);

  if (diffSecs < 60) return `${diffSecs} secs ago`;
  if (diffSecs < 3600) return `${Math.floor(diffSecs / 60)} mins ago`;
  return `${Math.floor(diffSecs / 3600)} hours ago`;
}

// Socket.IO connection handling
io.on("connection", async (socket) => {
  console.log("Client connected:", socket.id);
  connectedClients.add(socket);

  // Send initial data from Supabase
  const activities = await getActivities();
  socket.emit("activities", activities);

  // Handle client disconnection
  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
    connectedClients.delete(socket);
  });

  // Handle requests for new data
  socket.on("requestActivities", async () => {
    const activities = await getActivities();
    socket.emit("activities", activities);
  });
});

// Set up Supabase real-time subscription
const setupSupabaseRealtime = () => {
  const subscription = supabase
    .channel("mayhem_transactions")
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "mayhem_transactions",
      },
      (payload) => {
        console.log("New transaction from Supabase:", payload.new);

        // Convert to activity format
        const newActivity = {
          signature: payload.new.signature,
          time: getRelativeTime(payload.new.created_at),
          instructions: payload.new.instructions,
          by: payload.new.by_address,
          value: payload.new.value_sol,
          programs: payload.new.programs,
          status: payload.new.status,
          metadata_id: payload.new.metadata_id,
        };

        // Broadcast to all connected Socket.IO clients
        io.emit("newActivity", newActivity);
      }
    )
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "mayhem_transactions",
      },
      (payload) => {
        console.log("Transaction updated:", payload.new);
        // Handle updates if needed
      }
    )
    .subscribe();

  console.log("📡 Supabase real-time subscription active");
  return subscription;
};

// Start the real-time subscription
const supabaseSubscription = setupSupabaseRealtime();

// API endpoints
app.get("/api/activities", async (req, res) => {
  try {
    const activities = await getActivities();
    res.json(activities);
  } catch (error) {
    console.error("Error in /api/activities:", error);
    res.status(500).json({ error: "Failed to fetch activities" });
  }
});

app.get("/api/fee-timer", (req, res) => {
  res.json(feeClaimTimer);
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    connectedClients: connectedClients.size,
    supabase: "connected",
  });
});

// Insert a mock transaction to test Supabase realtime → Socket.IO streaming
app.post("/api/mock", async (req, res) => {
  try {
    const wallet = getWalletFromEnv();
    const randSig = crypto.randomBytes(32).toString("hex");
    const instructions = req.body?.instructions || "mock";
    const valueSol = req.body?.value_sol || (Math.random() * 0.01).toFixed(9);
    const programs = Number.isFinite(req.body?.programs)
      ? req.body.programs
      : 1;
    const status = req.body?.status || "Success";
    const metadataId = req.body?.metadata_id || null;

    const inserted = await insertTransaction({
      signature: randSig,
      instructions,
      by: wallet.publicKey.toBase58(),
      valueSol,
      programs,
      status,
      metadataId,
    });

    if (!inserted) return res.status(500).json({ error: "Insert failed" });
    res.json({ ok: true, inserted });
  } catch (e) {
    console.error("mock insert error:", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Orchestrated collect → (conditional subtract) buy → lock
// Body: { mint: string, lockSeconds?: number, minFeesSol?: number, slippage?: number }
app.post("/api/collect", async (req, res) => {
  try {
    const {
      mint,
      lockSeconds = 3600,
      minFeesSol = 0.09,
      slippage = 1,
    } = req.body || {};
    const result = await collectAndReinvest({
      mint,
      lockSeconds,
      minFeesSol,
      slippage,
    });
    res.json(result);
  } catch (error) {
    console.error("collect endpoint error:", error);
    res.status(500).json({ error: String(error?.message || error) });
  }
});

// Create a strict token lock stream
app.post("/api/lock", async (req, res) => {
  try {
    const result = await lockTokens(req.body);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Fee claim timer state
let feeClaimTimer = {
  minutes: 1,
  seconds: 10,
  isActive: true,
  isInProgress: false,
};

const DEFAULT_REINVEST_MINT = process.env.DEFAULT_REINVEST_MINT || null;
let isCollecting = false;

if (DEFAULT_REINVEST_MINT) {
  console.log(`✅ DEFAULT_REINVEST_MINT configured: ${DEFAULT_REINVEST_MINT}`);
} else {
  console.log(
    `⚠️  DEFAULT_REINVEST_MINT not set - timer will countdown but won't trigger fee collection`
  );
}

// Start fee claim timer
function startFeeClaimTimer() {
  console.log(
    `⏰ Starting timer at ${feeClaimTimer.minutes}:${feeClaimTimer.seconds
      .toString()
      .padStart(2, "0")}`
  );
  setInterval(() => {
    if (feeClaimTimer.isInProgress) {
      // If in progress, don't countdown - just broadcast current state
      io.emit("feeClaimTimerUpdate", feeClaimTimer);
      return;
    }

    if (feeClaimTimer.seconds > 0) {
      feeClaimTimer.seconds--;
    } else if (feeClaimTimer.minutes > 0) {
      feeClaimTimer.minutes--;
      feeClaimTimer.seconds = 59;
    } else {
      // Timer reached 0, set in progress and trigger collect if configured
      if (!isCollecting && DEFAULT_REINVEST_MINT) {
        feeClaimTimer.isInProgress = true;
        isCollecting = true;

        // Broadcast in-progress state immediately
        io.emit("feeClaimTimerUpdate", feeClaimTimer);
        io.emit("feeClaimInProgress", true);

        console.log("🔄 Starting fee collection process...");

        collectAndReinvest({ mint: DEFAULT_REINVEST_MINT })
          .then((result) => {
            console.log("✅ Fee collection completed:", result);
          })
          .catch((e) => {
            console.error("❌ Auto collect error:", e);
          })
          .finally(() => {
            isCollecting = false;
            feeClaimTimer.isInProgress = false;
            feeClaimTimer.minutes = 5;
            feeClaimTimer.seconds = 0;

            // Broadcast completion and reset timer
            io.emit("feeClaimTimerUpdate", feeClaimTimer);
            io.emit("feeClaimInProgress", false);
            console.log(
              "🔄 Fee collection process completed, timer reset to 5:00"
            );
          });
      } else {
        // No mint configured or already collecting, just reset timer
        feeClaimTimer.isInProgress = false;
        feeClaimTimer.minutes = 5;
        feeClaimTimer.seconds = 0;
      }
    }

    console.log(
      `⏰ Timer: ${feeClaimTimer.minutes}:${feeClaimTimer.seconds
        .toString()
        .padStart(2, "0")}`
    );

    // Broadcast timer update to all connected clients
    io.emit("feeClaimTimerUpdate", feeClaimTimer);
  }, 1000);
}

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Mayhem backend server running on port ${PORT}`);
  console.log(`📡 WebSocket server ready for connections`);

  // Start the fee claim timer
  startFeeClaimTimer();
  console.log("⏰ Fee claim timer started");
});

module.exports = { collectAndReinvest };

// TODO: Implement real Solana WebSocket monitoring
// This would involve:
// 1. Connecting to Solana WebSocket for real-time transaction monitoring
// 2. Filtering for PumpFun-related transactions
// 3. Processing fee collection events
// 4. Monitoring reinvestment activities
// 5. Tracking Streamflow locking events
