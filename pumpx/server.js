const express = require("express");
const cors = require("cors");
const fetch = require("node-fetch");
const {
    Keypair,
    Connection,
    PublicKey,
    SystemProgram,
    Transaction,
    sendAndConfirmTransaction,
    LAMPORTS_PER_SOL,
    VersionedTransaction,
} = require("@solana/web3.js");
const bs58 = require("bs58");
const FormData = require("form-data");
const multer = require("multer");
const fs = require("fs");
const path = require("path");

// --- Basic Server Setup ---
const app = express();
const PORT = process.env.PORT || 5000;
const connection = new Connection("https://api.mainnet-beta.solana.com", "confirmed");

// --- Middleware ---
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// --- File Handling & Logging ---
const uploadDir = "./uploads";
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, "uploads/"),
    filename: (req, file, cb) => cb(null, Date.now() + path.extname(file.originalname)),
});
const upload = multer({ storage: storage });
const WALLET_LOG_FILE = path.join(__dirname, "pump_wallets_log.json");

// In-memory storage for user data and launch state
const userWallets = {};

// --- Helper Functions ---
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function executeTrade(apiKey, tradeParams) {
    try {
        const response = await fetch(`https://pumpportal.fun/api/trade?api-key=${apiKey}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(tradeParams),
        });
        const data = await response.json();
        if (!response.ok || !data.signature) {
            const errorMessage = data.error || data.message || JSON.stringify(data);
            throw new Error(`Trade failed: ${errorMessage}`);
        }
        return data;
    } catch (error) {
        console.error("Error in executeTrade:", error.message);
        throw error;
    }
}

async function executeLocalTrade(tradeParams, signerKeyPair) {
    try {
        const response = await fetch(`https://pumpportal.fun/api/trade-local`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(tradeParams),
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Failed to generate transaction: ${errorText}`);
        }
        const data = await response.arrayBuffer();
        const tx = VersionedTransaction.deserialize(new UintArray(data));
        tx.sign([signerKeyPair]);
        const signature = await connection.sendTransaction(tx, { skipPreflight: true });
        console.log(`  -> Local trade sent. Signature: ${signature}`);
        return { signature };
    } catch (error) {
        console.error("Error in executeLocalTrade:", error.message);
        throw error;
    }
}

// --- API Endpoints ---

app.get("/api/create-wallet", async (req, res) => {
    try {
        const response = await fetch("https://pumpportal.fun/api/create-wallet", { method: "GET" });
        if (!response.ok) throw new Error(`API failed: ${response.status}`);
        const data = await response.json();
        userWallets[data.apiKey] = {
            publicKey: data.walletPublicKey,
            secretKey: data.privateKey,
            currentLaunch: null, // Initialize launch state
        };
        res.status(200).json({
            wallet: { publicKey: data.walletPublicKey, secretKey: data.privateKey },
            apiKey: data.apiKey,
        });
    } catch (error) {
        res.status(500).json({ error: "Failed to create wallet.", details: error.message });
    }
});

app.get("/api/balance/:apiKey", async (req, res) => {
    // This endpoint remains the same
    const { apiKey } = req.params;
    const wallet = userWallets[apiKey];
    if (!wallet) return res.status(404).json({ error: "Wallet not found." });
    try {
        const publicKey = new PublicKey(wallet.publicKey);
        const balanceInSol = (await connection.getBalance(publicKey)) / LAMPORTS_PER_SOL;
        res.status(200).json({ balance: balanceInSol });
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch balance." });
    }
});

app.post("/api/withdraw", async (req, res) => {
    // This endpoint remains the same
    const { apiKey, recipientAddress, amount } = req.body;
    const wallet = userWallets[apiKey];
    if (!wallet) return res.status(404).json({ error: "Wallet not found." });
    if (!recipientAddress || !amount || parseFloat(amount) <= 0) {
        return res.status(400).json({ error: "Valid address and amount required." });
    }
    try {
        const fromKeypair = Keypair.fromSecretKey(bs58.decode(wallet.secretKey));
        const amountInLamports = parseFloat(amount) * LAMPORTS_PER_SOL;
        if ((await connection.getBalance(fromKeypair.publicKey)) < amountInLamports) {
            return res.status(400).json({ error: "Insufficient SOL balance." });
        }
        const transaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: fromKeypair.publicKey, toPubkey: new PublicKey(recipientAddress), lamports: amountInLamports }));
        const signature = await sendAndConfirmTransaction(connection, transaction, [fromKeypair]);
        res.status(200).json({ message: "Withdrawal successful!", signature });
    } catch (error) {
        res.status(500).json({ error: "Withdrawal failed.", details: error.message });
    }
});

// [MODIFIED] Launch now only sets up, it does not pump automatically
app.post("/api/launch-token", upload.single("mediaFile"), async (req, res) => {
    const { apiKey, name, symbol, description, website, twitter, telegram, devBuyAmount, totalPumpAmount, pumpWallets, distributionProfile } = req.body;
    const mediaFile = req.file;

    if (!apiKey || !userWallets[apiKey]) return res.status(401).json({ error: "Invalid API key." });
    if (!mediaFile) return res.status(400).json({ error: "Media file is required." });

    try {
        const mainKeypair = Keypair.fromSecretKey(bs58.decode(userWallets[apiKey].secretKey));
        const totalCost = parseFloat(devBuyAmount) + parseFloat(totalPumpAmount) + 0.05;
        const balanceInSol = (await connection.getBalance(mainKeypair.publicKey)) / LAMPORTS_PER_SOL;

        if (balanceInSol < totalCost) {
            return res.status(400).json({ error: "Insufficient Funds", details: `Wallet has ${balanceInSol.toFixed(4)} SOL, but needs ~${totalCost.toFixed(4)} SOL.` });
        }

        console.log("\n--- Starting Setup and Launch Sequence ---");
        const walletsToFund = parseInt(pumpWallets, 10);
        const pumpKeypairs = Array.from({ length: walletsToFund }, () => Keypair.generate());

        const launchLog = { timestamp: new Date().toISOString(), tokenName: name, pumpWallets: pumpKeypairs.map(kp => ({ publicKey: kp.publicKey.toBase58(), secretKey: bs58.encode(kp.secretKey) })) };
        let logs = fs.existsSync(WALLET_LOG_FILE) ? JSON.parse(fs.readFileSync(WALLET_LOG_FILE, 'utf-8')) : [];
        logs.push(launchLog);
        fs.writeFileSync(WALLET_LOG_FILE, JSON.stringify(logs, null, 2));
        console.log(`Logged ${walletsToFund} pump wallet keys.`);

        // [NEW] Funding Logic for Fixed vs. Random
        const totalPump = parseFloat(totalPumpAmount);
        let fundingAmounts = [];
        if (distributionProfile === 'fixed') {
            const amountPerWallet = totalPump / walletsToFund;
            fundingAmounts = Array(walletsToFund).fill(amountPerWallet);
        } else { // Random
            let weights = Array.from({ length: walletsToFund }, () => Math.random() + 0.5); // Add 0.5 to avoid super small values
            const totalWeight = weights.reduce((a, b) => a + b, 0);
            fundingAmounts = weights.map(w => (w / totalWeight) * totalPump);
        }

        console.log(`Funding ${walletsToFund} pump wallets (${distributionProfile} distribution)...`);
        for (let i = 0; i < pumpKeypairs.length; i++) {
            const transaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: mainKeypair.publicKey, toPubkey: pumpKeypairs[i].publicKey, lamports: fundingAmounts[i] * LAMPORTS_PER_SOL }));
            await sendAndConfirmTransaction(connection, transaction, [mainKeypair]);
            console.log(`  -> Funded wallet ${i + 1}/${walletsToFund} with ${fundingAmounts[i].toFixed(5)} SOL`);
            await delay(1000);
        }

        const mintKeypair = Keypair.generate();
        const form = new FormData();
        form.append("file", fs.createReadStream(mediaFile.path));
        form.append("name", name);
        form.append("symbol", symbol);
        form.append("description", description);
        if (twitter) form.append("twitter", twitter);
        if (telegram) form.append("telegram", telegram);
        if (website) form.append("website", website);
        form.append("showName", "true");

        const metadataResponse = await fetch("https://pump.fun/api/ipfs", { method: "POST", body: form });
        const metadataJSON = await metadataResponse.json();

        const createTxPayload = {
            action: "create",
            tokenMetadata: { name: metadataJSON.metadata.name, symbol: metadataJSON.metadata.symbol, uri: metadataJSON.metadataUri },
            mint: bs58.encode(mintKeypair.secretKey),
            denominatedInSol: "true",
            amount: parseFloat(devBuyAmount),
            slippage: 25,
            priorityFee: 0.005,
            pool: "pump",
        };
        console.log(`Executing create transaction...`);
        const createResult = await executeTrade(apiKey, createTxPayload);
        const mintAddress = createResult.mint;
        console.log("Token creation successful. Mint:", mintAddress);

        // [CRITICAL] Save the launch state to memory for manual control
        userWallets[apiKey].currentLaunch = {
            mintAddress: mintAddress,
            pumpKeypairs: pumpKeypairs.map(kp => ({ keypair: kp, solAmount: fundingAmounts.shift() })),
            usedWallets: 0
        };

        res.status(200).json({
            message: "Setup successful! Ready for manual pump.",
            mintAddress: mintAddress,
            pumpWalletsCount: walletsToFund,
        });

    } catch (error) {
        res.status(500).json({ error: "Launch failed.", details: error.message });
    } finally {
        if (mediaFile && mediaFile.path) fs.unlinkSync(mediaFile.path);
    }
});


// [NEW] Endpoint for manual, one-by-one pumping
app.post("/api/pump-one", async (req, res) => {
    const { apiKey, mintAddress } = req.body;
    const user = userWallets[apiKey];

    if (!user || !user.currentLaunch || user.currentLaunch.mintAddress !== mintAddress) {
        return res.status(404).json({ error: "No active launch found for this session." });
    }

    const { currentLaunch } = user;
    if (currentLaunch.usedWallets >= currentLaunch.pumpKeypairs.length) {
        return res.status(400).json({ error: "All pump wallets have been used." });
    }

    try {
        const walletToUse = currentLaunch.pumpKeypairs[currentLaunch.usedWallets];
        console.log(`Executing manual pump #${currentLaunch.usedWallets + 1} from wallet ${walletToUse.keypair.publicKey.toBase58().slice(0, 4)}...`);

        const pumpBuyPayload = {
            publicKey: walletToUse.keypair.publicKey.toBase58(),
            action: "buy",
            mint: mintAddress,
            denominatedInSol: "true",
            amount: walletToUse.solAmount * 0.95, // Use 95% of funded SOL
            slippage: 25,
            priorityFee: 0.0001,
            pool: "auto",
        };

        await executeLocalTrade(pumpBuyPayload, walletToUse.keypair);
        currentLaunch.usedWallets++; // Mark this wallet as used

        res.status(200).json({ message: `Pump #${currentLaunch.usedWallets} successful.` });
    } catch (error) {
        res.status(500).json({ error: "Pump action failed.", details: error.message });
    }
});


// [MODIFIED] Sells only the dev wallet holdings
app.post("/api/sell-dev", async (req, res) => {
    const { apiKey, mintAddress } = req.body;
    if (!apiKey || !userWallets[apiKey]) return res.status(401).json({ error: "Invalid API key." });
    if (!mintAddress) return res.status(400).json({ error: "Mint address is required." });

    try {
        const sellPayload = { action: "sell", mint: mintAddress, denominatedInSol: "false", amount: 100, slippage: 25, priorityFee: 0.005, pool: "auto" };
        const sellResult = await executeTrade(apiKey, sellPayload);
        res.status(200).json({ message: "Dev tokens sold successfully.", signature: sellResult.signature });
    } catch (error) {
        res.status(500).json({ error: "Dev sell failed.", details: error.message });
    }
});


// [NEW] Sells dev holdings, used pump wallets, and recovers SOL from unused pump wallets
app.post("/api/sell-all", async (req, res) => {
    const { apiKey, mintAddress } = req.body;
    const user = userWallets[apiKey];
    if (!user || !user.currentLaunch || user.currentLaunch.mintAddress !== mintAddress) {
        return res.status(404).json({ error: "No active launch found." });
    }

    console.log("\n--- INITIATING SELL ALL SEQUENCE ---");
    const { currentLaunch } = user;
    const mainKeypair = Keypair.fromSecretKey(bs58.decode(user.secretKey));
    let finalSignatures = [];

    try {
        // 1. Sell Dev Holdings (if any)
        console.log("Attempting to sell dev holdings...");
        try {
            const devSellPayload = { action: "sell", mint: mintAddress, denominatedInSol: "false", amount: 100, slippage: 40, priorityFee: 0.005, pool: "auto" };
            const sellResult = await executeTrade(apiKey, devSellPayload);
            finalSignatures.push({ wallet: "dev", signature: sellResult.signature });
            console.log(" -> Dev sell successful.");
        } catch (e) {
            console.log(" -> Dev holdings already sold or none exist. Skipping.");
        }

        // 2. Sell from USED pump wallets
        console.log(`Attempting to sell from ${currentLaunch.usedWallets} used pump wallets...`);
        for (let i = 0; i < currentLaunch.usedWallets; i++) {
            const walletToUse = currentLaunch.pumpKeypairs[i];
            try {
                const pumpSellPayload = { publicKey: walletToUse.keypair.publicKey.toBase58(), action: "sell", mint: mintAddress, denominatedInSol: "false", amount: 100, slippage: 40, priorityFee: 0.0001, pool: "auto" };
                const sellResult = await executeLocalTrade(pumpSellPayload, walletToUse.keypair);
                finalSignatures.push({ wallet: `pump_${i+1}`, signature: sellResult.signature });
                console.log(` -> Pump wallet ${i+1} sell successful.`);
            } catch (e) {
                console.log(` -> Pump wallet ${i+1} sell failed or has no tokens. Skipping.`);
            }
            await delay(500); // Small delay between sells
        }

        // 3. Recover SOL from UNUSED pump wallets
        const unusedCount = currentLaunch.pumpKeypairs.length - currentLaunch.usedWallets;
        console.log(`Attempting to recover SOL from ${unusedCount} unused pump wallets...`);
        for (let i = currentLaunch.usedWallets; i < currentLaunch.pumpKeypairs.length; i++) {
            const walletToUse = currentLaunch.pumpKeypairs[i];
            try {
                const balance = await connection.getBalance(walletToUse.keypair.publicKey);
                const fee = 5000; // Standard transaction fee in lamports
                if (balance > fee) {
                    const transaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: walletToUse.keypair.publicKey, toPubkey: mainKeypair.publicKey, lamports: balance - fee }));
                    const signature = await sendAndConfirmTransaction(connection, transaction, [walletToUse.keypair]);
                    finalSignatures.push({ wallet: `recover_${i+1}`, signature });
                    console.log(` -> Recovered SOL from pump wallet ${i+1}.`);
                }
            } catch (e) {
                console.log(` -> Failed to recover SOL from pump wallet ${i+1}.`);
            }
            await delay(1000);
        }

        console.log("--- SELL ALL SEQUENCE FINISHED ---");
        res.status(200).json({ message: "Sell All sequence completed.", signatures: finalSignatures });

    } catch (error) {
        res.status(500).json({ error: "Sell All sequence failed.", details: error.message });
    }
});


// --- Server Start ---
app.listen(PORT, () => {
    console.log(`PumpForge Backend Server is running on http://localhost:${PORT}`);
});