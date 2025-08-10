#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
import { withPaymentInterceptor } from 'x402-axios';
import { evm } from 'x402/types';
import { createWalletClient, http, publicActions } from 'viem';
import * as dotenv from 'dotenv';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

dotenv.config();

const { RESOURCE_SERVER_URL, PRIVATE_KEY } = process.env;
if (!RESOURCE_SERVER_URL || !PRIVATE_KEY) throw new Error('missing RESOURCE_SERVER_URL or PRIVATE_KEY env vars');

const account = privateKeyToAccount(PRIVATE_KEY as `0x${string}`);
const wallet = createWalletClient({
  account,
  chain: base,
  transport: http()
}).extend(publicActions);

const client = withPaymentInterceptor(
  axios.create({ 
    baseURL: RESOURCE_SERVER_URL,
    timeout: 60000
  }), 
  wallet as any
);

const server = new Server(
  {
    name: 'x402-usdc-bridge',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Indexer lookup configuration for Algorand-family chains
const ARAMID_CONFIRM_NOTE_PREFIX = 'aramid-confirm/v1:j';
const NOTE_PREFIX_BASE64 = Buffer.from(ARAMID_CONFIRM_NOTE_PREFIX, 'utf8').toString('base64');
const INDEXER_BASE_URLS: Record<'algorand' | 'voi', string> = {
  algorand: 'https://mainnet-idx.4160.nodely.dev',
  voi: 'https://mainnet-idx.voi.nodely.dev',
};

// Default known sender on Algorand for Aramid confirmations
const DEFAULT_ARAMID_SENDER_ALGO = 'ARAMIDFJYV2TOFB5MRNZJIXBSAVZCVAUDAPFGKR5PNX4MTILGAZABBTXQQ';

type BridgeStatusResult = {
  status: 'confirmed' | 'not_found' | 'error';
  chain: 'algorand' | 'voi';
  sourceTxId: string;
  destinationTxId?: string;
  confirmedRound?: number;
  roundTime?: number; // unix seconds
  raw?: any;
  error?: string;
};

function decodeNoteBase64ToUtf8(noteBase64?: string): string | undefined {
  if (!noteBase64) return undefined;
  try {
    return Buffer.from(noteBase64, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
}

function parseAramidConfirmPayload(noteText?: string): any | undefined {
  if (!noteText) return undefined;
  if (!noteText.startsWith(ARAMID_CONFIRM_NOTE_PREFIX)) return undefined;
  const jsonPart = noteText.slice(ARAMID_CONFIRM_NOTE_PREFIX.length);
  try {
    return JSON.parse(jsonPart);
  } catch {
    return undefined;
  }
}

async function findBridgeConfirmation(
  chain: 'algorand' | 'voi',
  sourceTxId: string,
  options?: {
    limitPerPage?: number;
    maxPages?: number;
    lookbackMinutes?: number; // defaults to 30
  }
): Promise<BridgeStatusResult> {
  const baseUrl = INDEXER_BASE_URLS[chain];
  const limit = options?.limitPerPage ?? 50;
  const maxPages = options?.maxPages ?? 10;
  const lookbackMinutes = options?.lookbackMinutes ?? 30;
  const afterTimeIso = new Date(Date.now() - Math.max(1, lookbackMinutes) * 60_000).toISOString();

  let nextToken: string | undefined = undefined;
  const normalizedSourceTxId = sourceTxId.toLowerCase();

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const params: Record<string, string | number> = {
      'note-prefix': NOTE_PREFIX_BASE64,
      limit,
    };
    if (nextToken) params.next = nextToken as any;
    // Always restrict to Aramid sender on Algorand
    if (chain === 'algorand') {
      params.address = DEFAULT_ARAMID_SENDER_ALGO;
      (params as any)['address-role'] = 'sender';
    }
    (params as any)['after-time'] = afterTimeIso;

    const url = `${baseUrl.replace(/\/$/, '')}/v2/transactions`;
    const resp = await axios.get(url, { params });
    const transactions: any[] = resp?.data?.transactions ?? [];

    for (const tx of transactions) {
      const noteText = decodeNoteBase64ToUtf8(tx?.note);
      const payload = parseAramidConfirmPayload(noteText);
      if (!payload) continue;

      const payloadSourceTxId: string | undefined = payload?.sourceTxId;
      if (payloadSourceTxId && payloadSourceTxId.toLowerCase() === normalizedSourceTxId) {
        return {
          status: 'confirmed',
          chain,
          sourceTxId,
          destinationTxId: tx?.id,
          confirmedRound: tx?.['confirmed-round'],
          roundTime: tx?.['round-time'],
          raw: tx,
        };
      }
    }

    nextToken = resp?.data?.['next-token'];
    if (!nextToken) break;
  }

  return { status: 'not_found', chain, sourceTxId };
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'bridge_usdc',
        description: 'Bridge USDC to destination chain via Aramid',
        inputSchema: {
          type: 'object',
          properties: {
            chain: {
              type: 'string',
              enum: ['algorand', 'voi'],
              description: 'Destination chain'
            },
            amount: {
              type: 'string',
              description: 'Amount of USDC to bridge'
            },
            destinationAddress: {
              type: 'string',
              description: 'Destination address'
            },
            memo: {
              type: 'string',
              description: 'Optional memo'
            }
          },
          required: ['chain', 'amount', 'destinationAddress']
        }
      },
      {
        name: 'check_bridge_status',
        description: 'Check the destination-chain confirmation for a prior bridge by searching Algorand/Voi indexers for the Aramid confirmation note containing a given Base tx hash.',
        inputSchema: {
          type: 'object',
          properties: {
            chain: {
              type: 'string',
              enum: ['algorand', 'voi'],
              description: 'Destination chain to search'
            },
            sourceTxId: {
              type: 'string',
              description: 'Source Base transaction hash (0x...) returned when the bridge was submitted.'
            },
            lookbackMinutes: {
              type: 'number',
              description: 'Minutes to search back from now; defaults to 30.'
            },
            maxPages: {
              type: 'number',
              description: 'Optional pagination cap; defaults to 10 pages of 50 results each.'
            }
          },
          required: ['chain', 'sourceTxId']
        }
      }
    ]
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === 'bridge_usdc') {
    try {
      const payload = {
        chain: args.chain,
        amount: args.amount,
        destinationAddress: args.destinationAddress,
        memo: args.memo || 'Bridge requested via Claude MCP'
      };

      const response = await client.post('/bridge', payload);
      const walletAddress = (wallet as any)?.account?.address ?? (wallet as any)?.address ?? 'unknown';
      return {
        content: [{ type: 'text', text: `Bridge executed: ${JSON.stringify(response.data)} | Wallet: ${walletAddress}` }]
      };
    } catch (err: any) {
      const walletAddress = (wallet as any)?.account?.address ?? (wallet as any)?.address ?? 'unknown';
      const retriedWithPayment = Boolean(err?.config?.__is402Retry);
      const chainId = (wallet as any)?.chain?.id ?? 'unknown';
      return { content: [{ type: 'text', text: `Bridge failed: ${err?.message} | Status: ${err.response?.status} | Data: ${JSON.stringify(err.response?.data)} | Wallet: ${walletAddress} | ChainId: ${chainId} | RetriedWithPayment: ${retriedWithPayment}` }] };
    }
  }

  if (name === 'check_bridge_status') {
    try {
      const chain = (args?.chain as 'algorand' | 'voi');
      const sourceTxId = (args?.sourceTxId as string);
      const maxPages = (args?.maxPages as number | undefined);
      const lookbackMinutes = (args?.lookbackMinutes as number | undefined);

      if (!chain || (chain !== 'algorand' && chain !== 'voi')) {
        throw new Error("Invalid 'chain' - expected 'algorand' or 'voi'");
      }
      if (typeof sourceTxId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(sourceTxId)) {
        throw new Error("Invalid 'sourceTxId' - expected 66-char 0x-prefixed hex hash");
      }

      const result = await findBridgeConfirmation(chain, sourceTxId, { maxPages, lookbackMinutes });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err: any) {
      const errorText = err?.message || String(err);
      const fail: BridgeStatusResult = { status: 'error', chain: ((args?.chain as 'algorand' | 'voi') ?? 'algorand'), sourceTxId: (args?.sourceTxId as string), error: errorText } as any;
      return { content: [{ type: 'text', text: JSON.stringify(fail) }] };
    }
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);

