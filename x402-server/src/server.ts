import express from "express";
import bodyParser from "body-parser";
import { ethers } from "ethers";
import { paymentMiddleware } from "x402-express";
import { exact } from "x402/schemes";
import { useFacilitator } from "x402/verify";
import { settleResponseHeader } from "x402/types";
import { CdpClient } from "@coinbase/cdp-sdk";
import { generateJwt } from "@coinbase/cdp-sdk/auth";
import dotenv from "dotenv";

dotenv.config();

const jsonReplacer = (_key: string, value: any) => (typeof value === 'bigint' ? value.toString() : value);

const PORT = process.env.PORT || 4021;

// Base Mainnet RPC (Coinbase public)
const BASE_RPC_URL = "https://mainnet.base.org";

// Hardcoded contracts
const USDC_ADDRESS: `0x${string}` = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as `0x${string}`;

// X402 Payment Configuration  
const PAYMENT_RECIPIENT = process.env.PAYMENT_RECIPIENT;

if (!PAYMENT_RECIPIENT) {
  throw new Error("PAYMENT_RECIPIENT environment variable is required");
}

console.log('X402 Config:', {
  USDC_ADDRESS,
  PAYMENT_RECIPIENT,
  chainId: 8453
});
const ARAMID_BRIDGE_ADDRESS: `0x${string}` = "0xC7FAA8f8C6D9Dc05ABf3C5aa741a38F9A6d1C263" as `0x${string}`;

// Aramid ABI (lockTokens only)
const ARAMID_BRIDGE_ABI = [
  "function lockTokens(address feeTokenAddr, uint256 feeAmount, address rootTokenAddr, uint256 rootAmount, (uint32 chainId, string tokenId, uint256 amount, string addressId) destinationChainData, string note) payable returns (bool)"
];
const IERC20_ABI = [
  "function approve(address spender, uint256 value) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)"
];

// Allowed destinations
const DESTINATION_CHAINS: Record<
  string,
  { chainId: number; tokenId: string }
> = {
  algorand: { chainId: 416001, tokenId: "31566704" },
  voi: { chainId: 416101, tokenId: "302190" }
};

// Initialize CDP client and account
const cdp = new CdpClient();
const ACCOUNT_NAME = process.env.CDP_ACCOUNT_NAME;
const CDP_API_KEY_ID = process.env.CDP_API_KEY_ID;
const CDP_API_KEY_SECRET = process.env.CDP_API_KEY_SECRET;

if (!ACCOUNT_NAME) throw new Error("CDP_ACCOUNT_NAME environment variable is required");
if (!CDP_API_KEY_ID) throw new Error("CDP_API_KEY_ID environment variable is required");
if (!CDP_API_KEY_SECRET) throw new Error("CDP_API_KEY_SECRET environment variable is required");

const app = express();
app.use(bodyParser.json());

// Give incoming requests a basic correlation id and log key differences (first and retry)
app.use((req, _res, next) => {
  const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  (req as any)._reqId = reqId;
  const xPayment = req.header('X-PAYMENT');
  const xPaymentPreview = xPayment ? `${xPayment.slice(0, 24)}... (len=${xPayment.length})` : 'none';
  console.log(`[req ${reqId}] ${req.method} ${req.originalUrl} | X-PAYMENT: ${xPaymentPreview} | UA: ${req.header('User-Agent')}`);
  next();
});

// Proxy facilitator with detailed logging to compare first vs retry requests
const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";

app.post("/__facilitator/verify", async (req, res) => {
  const reqId = (req as any)._reqId ?? 'no-id';
  try {
    console.log(`[req ${reqId}] → facilitator /verify request:`, req.body);
    const fRes = await fetch(`${DEFAULT_FACILITATOR_URL}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });
    const text = await fRes.text();
    console.log(`[req ${reqId}] ← facilitator /verify response: ${fRes.status} ${fRes.statusText} body=${text}`);
    res.status(fRes.status).type(fRes.headers.get('content-type') || 'application/json').send(text);
  } catch (err: any) {
    console.error(`[req ${reqId}] facilitator /verify error:`, err?.message || err);
    res.status(502).json({ error: `Proxy verify failed: ${err?.message || String(err)}` });
  }
});

app.post("/__facilitator/settle", async (req, res) => {
  const reqId = (req as any)._reqId ?? 'no-id';
  try {
    console.log(`[req ${reqId}] → facilitator /settle request:`, req.body);
    const fRes = await fetch(`${DEFAULT_FACILITATOR_URL}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });
    const text = await fRes.text();
    console.log(`[req ${reqId}] ← facilitator /settle response: ${fRes.status} ${fRes.statusText} body=${text}`);
    res.status(fRes.status).type(fRes.headers.get('content-type') || 'application/json').send(text);
  } catch (err: any) {
    console.error(`[req ${reqId}] facilitator /settle error:`, err?.message || err);
    res.status(502).json({ error: `Proxy settle failed: ${err?.message || String(err)}` });
  }
});

app.get("/__facilitator/discovery/resources", async (req, res) => {
  const reqId = (req as any)._reqId ?? 'no-id';
  try {
    const q = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    console.log(`[req ${reqId}] → facilitator /discovery/resources${q}`);
    const fRes = await fetch(`${DEFAULT_FACILITATOR_URL}/discovery/resources${q}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' }
    });
    const text = await fRes.text();
    console.log(`[req ${reqId}] ← facilitator /discovery/resources response: ${fRes.status} ${fRes.statusText} body=${text}`);
    res.status(fRes.status).type(fRes.headers.get('content-type') || 'application/json').send(text);
  } catch (err: any) {
    console.error(`[req ${reqId}] facilitator /discovery/resources error:`, err?.message || err);
    res.status(502).json({ error: `Proxy list failed: ${err?.message || String(err)}` });
  }
});

// Debug/diagnostic middleware: improve 402 error visibility and include whether X-PAYMENT was present
app.use((req, res, next) => {
  const sawPaymentHeader = Boolean(req.header('X-PAYMENT'));
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    try {
      if (res.statusCode === 402 && body && typeof body === 'object') {
        const originalError = (body as any).error;
        let errorAsString = originalError;
        if (originalError && typeof originalError === 'object') {
          errorAsString = (originalError as any).message || JSON.stringify(originalError);
        }
        body = {
          ...body,
          error: errorAsString,
          debug: { sawXPaymentHeader: sawPaymentHeader, reqId: (req as any)._reqId }
        };
      }
    } catch (_) {
      // noop
    }
    return originalJson(body);
  }) as any;
  next();
});

// Debug middleware
app.use((req, res, next) => {
  console.log(`[req ${(req as any)._reqId}] Body:`, req.body);
  next();
});

// Send via Coinbase CDP SDK
async function sendViaCDP(to: `0x${string}`, data: `0x${string}`, value: bigint = 0n) {
  console.log('\n💰 Initiating CDP transaction...');
  console.log(`Account Name: ${ACCOUNT_NAME}`);
  console.log(`To: ${to}`);
  console.log(`Data: ${data}`);
  console.log(`Value: ${value.toString()}`);
  
  try {
    // Get or create the named account
    console.log('🔑 Getting or creating CDP account...');
    const namedAccount = await cdp.evm.getOrCreateAccount({
      name: ACCOUNT_NAME!
    });
    console.log(`✅ Account retrieved: ${namedAccount.address}`);

    // Prepare EIP-1559 fields (gas, fees) and ensure BigInt types
    const provider = new ethers.JsonRpcProvider(BASE_RPC_URL);
    const feeData = await provider.getFeeData();
    const priorityTip = feeData.maxPriorityFeePerGas ?? ethers.parseUnits('1', 'gwei');
    const maxFee = feeData.maxFeePerGas ?? ethers.parseUnits('10', 'gwei');
    const nonce = await provider.getTransactionCount(namedAccount.address, 'pending');
    const estimatedGas = await provider.estimateGas({ from: namedAccount.address as `0x${string}`, to, data, value });
    const gasWithBuffer = (estimatedGas * 12n) / 10n; // +20%

    console.log('⛽ Gas estimate:', estimatedGas.toString(), 'buffered:', gasWithBuffer.toString());
    console.log('💸 Fees:', { maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: priorityTip.toString() });

    console.log('📡 Sending transaction to base...');
    const transactionResult = await cdp.evm.sendTransaction({
      address: namedAccount.address,
      transaction: {
        to,
        data,
        value, // BigInt
        nonce,
        gas: gasWithBuffer,
        maxFeePerGas: maxFee,
        maxPriorityFeePerGas: priorityTip,
      },
      network: "base",
    });
    
    console.log('✅ Transaction successful!');
    console.log('Transaction Result:', JSON.stringify(transactionResult, null, 2));
    return transactionResult;
    
  } catch (error) {
    console.error('❌ CDP transaction failed:', error);
    throw error;
  }
}

async function sendAndWaitViaCDP(to: `0x${string}`, data: `0x${string}`, value: bigint = 0n) {
  const tx = await sendViaCDP(to, data, value);
  const provider = new ethers.JsonRpcProvider(BASE_RPC_URL);
  await provider.waitForTransaction(tx.transactionHash, 1);
  return tx;
}

async function ensureUsdcApproval(owner: `0x${string}`, spender: `0x${string}`, requiredAmount: bigint) {
  const provider = new ethers.JsonRpcProvider(BASE_RPC_URL);
  const usdc = new ethers.Contract(USDC_ADDRESS, IERC20_ABI, provider);
  const current: bigint = await usdc.allowance(owner, spender);
  if (current >= requiredAmount) {
    console.log(`🔓 Existing USDC allowance sufficient: ${current.toString()}`);
    return;
  }
  console.log(`🛂 USDC allowance insufficient (${current.toString()}), approving ${requiredAmount.toString()}...`);
  const iface = new ethers.Interface(IERC20_ABI);
  if (current > 0n) {
    const resetData = iface.encodeFunctionData("approve", [spender, 0n]) as `0x${string}`;
    await sendAndWaitViaCDP(USDC_ADDRESS, resetData, 0n);
  }
  const approveData = iface.encodeFunctionData("approve", [spender, requiredAmount]) as `0x${string}`;
  await sendAndWaitViaCDP(USDC_ADDRESS, approveData, 0n);
}

app.post("/bridge", async (req, res) => {
  try {
    const { chain, amount, destinationAddress, memo } = req.body;

    if (!chain || !amount || !destinationAddress) {
      return res.status(400).json({ error: "Missing required parameters: chain, amount, destinationAddress" });
    }

    const chainInfo = DESTINATION_CHAINS[chain?.toLowerCase()];
    if (!chainInfo) {
      return res.status(400).json({ error: "Unsupported chain. Use 'algorand' or 'voi'." });
    }

    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ error: "Invalid amount" });
    }

    // Build 402 accepts
    const amountAtomic = ethers.parseUnits(amount, 6);
    const accepts = [{
      scheme: 'exact',
      network: 'base',
      maxAmountRequired: amountAtomic.toString(),
      resource: `${req.protocol}://${req.headers.host}${req.path}`,
      description: '',
      mimeType: '',
      payTo: PAYMENT_RECIPIENT as string,
      maxTimeoutSeconds: 300,
      asset: USDC_ADDRESS,
      outputSchema: { input: { type: 'http', method: req.method.toUpperCase() } },
      extra: { name: 'USD Coin', version: '2' }
    }];

    const xPayment = req.header('X-PAYMENT');
    if (!xPayment) {
      return res.status(402).json({ x402Version: 1, error: 'X-PAYMENT header is required', accepts });
    }

    // Verify and settle with Coinbase facilitator BEFORE bridging
    const host = 'api.cdp.coinbase.com';
    const { verify, settle } = useFacilitator({
      url: 'https://api.cdp.coinbase.com/platform/v2/x402',
      createAuthHeaders: async () => {
        const mk = async (method: 'POST' | 'GET', path: string) => {
          const token = await generateJwt({
            apiKeyId: CDP_API_KEY_ID!,
            apiKeySecret: CDP_API_KEY_SECRET!,
            requestMethod: method,
            requestHost: host,
            requestPath: path,
          });
          return { Authorization: `Bearer ${token}` } as Record<string, string>;
        };
        return {
          verify: await mk('POST', '/platform/v2/x402/verify'),
          settle: await mk('POST', '/platform/v2/x402/settle'),
          list: await mk('GET', '/platform/v2/x402/supported'),
        } as any;
      }
    });

    const payload = exact.evm.decodePayment(xPayment);
    payload.x402Version = 1;

    const verifyResp = await verify(payload as any, accepts[0] as any);
    if (!verifyResp.isValid) {
      return res.status(402).json({ x402Version: 1, error: verifyResp.invalidReason || 'invalid payment', accepts });
    }

    const settleResp = await settle(payload as any, accepts[0] as any);
    if (!settleResp.success) {
      const errMsg = (settleResp as any).error || (settleResp as any).errorReason || 'settle failed';
      return res.status(402).json({ x402Version: 1, error: errMsg, accepts });
    }

    // Wait for settlement to be mined
    const settleTxHash: `0x${string}` | undefined = (settleResp as any).txHash || (settleResp as any).transaction;
    if (settleTxHash) {
      const provider = new ethers.JsonRpcProvider(BASE_RPC_URL);
      await provider.waitForTransaction(settleTxHash, 1);
    }

    // Expose settlement header
    res.setHeader('X-PAYMENT-RESPONSE', settleResponseHeader(settleResp as any));

    // Proceed with bridge now that funds are settled on PAYMENT_RECIPIENT
    await executeBridge(req, res, chain, amount, destinationAddress, memo);

  } catch (err: any) {
    console.error('Bridge error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Separate function to handle the actual bridge execution
async function executeBridge(req: any, res: any, chain: string, amount: string, destinationAddress: string, memo?: string) {
  console.log('\n🚀 Executing bridge transaction...');
  
  try {
    const chainInfo = DESTINATION_CHAINS[chain?.toLowerCase()];
    console.log(`Chain Info: ${JSON.stringify(chainInfo)}`);

    // Convert amount to atomic units (6 decimals for USDC)
    // The X402 payment IS the bridge amount, so we use the full amount
    const amountAtomic = ethers.parseUnits(amount, 6);
    const feeAmount = amountAtomic / 1000n; // 0.1% fee for Aramid
    const rootAmount = amountAtomic - feeAmount;
    
    console.log(`💰 Amount breakdown:`);
    console.log(`  Total: ${amountAtomic.toString()} (${amount} USDC)`);
    console.log(`  Fee: ${feeAmount.toString()} (0.1%)`);
    console.log(`  Root: ${rootAmount.toString()}`);

    const destinationChainData = {
      chainId: chainInfo.chainId,
      tokenId: chainInfo.tokenId,
      amount: rootAmount,
      addressId: destinationAddress
    };
    console.log(`🎯 Destination Chain Data: ${JSON.stringify(destinationChainData, jsonReplacer)}`);

    // Ensure the intermediary server wallet can spend freshly settled USDC
    const namedAccountForBridge = await cdp.evm.getOrCreateAccount({ name: ACCOUNT_NAME! });
    await ensureUsdcApproval(namedAccountForBridge.address as `0x${string}`, ARAMID_BRIDGE_ADDRESS, amountAtomic);

    console.log('🔧 Encoding Aramid lockTokens function call...');
    const iface = new ethers.Interface(ARAMID_BRIDGE_ABI);
    const bridgeData = iface.encodeFunctionData("lockTokens", [
      USDC_ADDRESS,         // feeTokenAddr
      feeAmount,            // feeAmount
      USDC_ADDRESS,         // rootTokenAddr
      rootAmount,           // rootAmount
      destinationChainData, // tuple
      memo || ""            // note
    ]) as `0x${string}`;
    console.log(`📝 Encoded bridge data: ${bridgeData}`);

    console.log("🔹 Submitting bridge transaction to Aramid...", {
      contract: ARAMID_BRIDGE_ADDRESS,
      chain,
      feeAmount: feeAmount.toString(),
      rootAmount: rootAmount.toString(),
      destinationChainData
    });

    const txResult = await sendViaCDP(ARAMID_BRIDGE_ADDRESS, bridgeData);
    console.log('✅ Bridge execution completed successfully!');

    const txResultSafe = JSON.parse(JSON.stringify(txResult, jsonReplacer));
    res.json({ success: true, txResult: txResultSafe });

  } catch (err: any) {
    console.error("❌ Bridge execution error:", err);
    console.error("Error stack:", err.stack);
    res.status(500).json({ error: err.message });
  }
}

app.listen(PORT, () => {
  console.log(`🚀 x402 Bridge Server running on port ${PORT}`);
});

