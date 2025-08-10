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

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(console.error);

