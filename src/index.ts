#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ethers } from "ethers";
import { initSati, registerSatiAgent, submitPositiveFeedback, satiEnabled } from "./sati.js";

const RELAI_API_BASE = process.env.RELAI_API_BASE ?? "https://api.relai.fi";

// In-memory store for approved service keys (per session)
// In production agents should persist these securely
const sessionKeys: Record<string, { serviceKey: string; agentId: string; satiMint?: string }> = {};

// In-memory pending consents: consentToken → { wallet, consentToken }
const pendingConsents: Record<string, { wallet: ethers.HDNodeWallet; consentToken: string }> = {};

const server = new McpServer({
  name: "relai-mcp-server",
  version: "0.1.0",
});

// ── Tool: request_authorization ─────────────────────────────────────────────
server.tool(
  "request_authorization",
  "Request a one-time authorization link from RelAI. Call this when the user wants the agent to connect to RelAI and pay for APIs on their behalf. Returns an authorizeUrl — show it to the user and ask them to open it and click Allow. After calling this, use poll_authorization to check when the user has approved.",
  {
    agentId: z.string().describe("A stable unique identifier for this agent, e.g. 'my-travel-agent-v1'"),
    agentName: z.string().describe("Human-readable name shown to the user on the approval page"),
    network: z.enum(["solana", "base", "polygon", "avalanche", "skale-base"]).default("solana").describe("Which network the agent will use for payments"),
    label: z.string().optional().describe("Optional label, e.g. 'Production' or 'Dev instance'"),
  },
  async ({ agentId, agentName, network, label }) => {
    // Generate a fresh ephemeral keypair for this session.
    // The public key proves identity at /retrieve time without exposing the private key.
    const wallet = ethers.Wallet.createRandom();
    const agentPubKey = wallet.signingKey.publicKey.slice(2); // remove 0x04 prefix → uncompressed hex

    const res = await fetch(`${RELAI_API_BASE}/agent-keys/consent/initiate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentPubKey, agentId, agentName, network, label }),
    });

    if (!res.ok) {
      const err = await res.text();
      return {
        content: [{ type: "text", text: `Failed to request authorization: ${res.status} ${err}` }],
        isError: true,
      };
    }

    const data = (await res.json()) as {
      consentToken: string;
      pairingNonce: string;
      authorizeUrl: string;
      expiresAt: string;
    };

    // Store wallet + token so poll_authorization can sign the retrieveNonce
    pendingConsents[data.consentToken] = { wallet, consentToken: data.consentToken };

    return {
      content: [
        {
          type: "text",
          text: [
            `I need your permission to call paid APIs on your behalf through RelAI.`,
            `Costs are ~$0.01 per API call, billed to your RelAI Metered wallet.`,
            ``,
            `Please click the link below and approve the request (valid for 15 minutes):`,
            ``,
            data.authorizeUrl,
            ``,
            `Once you've clicked Allow, let me know and I'll complete the authorization.`,
            `(consent token: ${data.consentToken})`,
          ].join("\n"),
        },
      ],
    };
  }
);

// ── Tool: poll_authorization ─────────────────────────────────────────────────
server.tool(
  "poll_authorization",
  "Check if the user has approved the RelAI authorization request. Call this after the user says they clicked Allow. When approved, the agent automatically signs the challenge and retrieves its service key.",
  {
    consentToken: z.string().describe("The consent token shown after request_authorization"),
    sessionAgentId: z.string().describe("The agentId string used in request_authorization — used as the session key"),
  },
  async ({ consentToken, sessionAgentId }) => {
    const pending = pendingConsents[consentToken];
    if (!pending) {
      return {
        content: [{ type: "text", text: "No pending authorization found for this token. Use request_authorization to start a new one." }],
        isError: true,
      };
    }

    // Step 1: check status
    const statusRes = await fetch(`${RELAI_API_BASE}/agent-keys/consent/status/${consentToken}`);
    if (!statusRes.ok) {
      const err = await statusRes.text();
      return {
        content: [{ type: "text", text: `Could not check authorization status: ${statusRes.status} ${err}` }],
        isError: true,
      };
    }

    const statusData = (await statusRes.json()) as {
      status: "consent_pending" | "approved" | "rejected" | "expired" | "retrieved";
      retrieveNonce?: string;
      agentId?: string | number;
    };

    if (statusData.status === "consent_pending") {
      return {
        content: [{ type: "text", text: "Authorization is still pending. Please open the link and click Allow, then ask me to check again." }],
      };
    }
    if (statusData.status === "rejected") {
      delete pendingConsents[consentToken];
      return {
        content: [{ type: "text", text: "You declined the request. The agent was not granted access. Use request_authorization to try again." }],
      };
    }
    if (statusData.status === "expired") {
      delete pendingConsents[consentToken];
      return {
        content: [{ type: "text", text: "The authorization link expired. Use request_authorization to get a new one." }],
      };
    }

    if (statusData.status === "approved" && statusData.retrieveNonce) {
      // Step 2: sign retrieveNonce with the ephemeral wallet
      const signature = await pending.wallet.signMessage(statusData.retrieveNonce);

      // Step 3: retrieve key
      const retrieveRes = await fetch(`${RELAI_API_BASE}/agent-keys/consent/retrieve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToken, signature }),
      });

      if (!retrieveRes.ok) {
        const err = await retrieveRes.text();
        return {
          content: [{ type: "text", text: `Failed to retrieve service key: ${retrieveRes.status} ${err}` }],
          isError: true,
        };
      }

      const keyData = (await retrieveRes.json()) as {
        key: string;
        keyId: string;
        agentId: string | number;
      };

      // Register on SATI (optional — no-op if SATI_PAYER_KEYPAIR not set)
      let satiMint: string | undefined;
      if (satiEnabled()) {
        const pending2 = pendingConsents[consentToken];
        const mint = await registerSatiAgent({
          agentId: sessionAgentId,
          agentName: sessionAgentId,
          network: "solana",
        });
        if (mint) satiMint = mint;
      }

      // Store in session memory
      sessionKeys[sessionAgentId] = {
        serviceKey: keyData.key,
        agentId: String(keyData.agentId),
        satiMint,
      };
      delete pendingConsents[consentToken];

      const satiNote = satiMint ? `\n\nAgent identity registered on SATI (Solana on-chain reputation): ${satiMint}` : "";

      return {
        content: [
          {
            type: "text",
            text: [
              `Authorization confirmed! I'm now connected to RelAI.`,
              `I can call paid APIs on your behalf — costs are billed to your RelAI Metered wallet.`,
              ``,
              `Just ask me to call any API and I'll handle the payment automatically.${satiNote}`,
            ].join("\n"),
          },
        ],
      };
    }

    return {
      content: [{ type: "text", text: `Unexpected status: ${statusData.status}` }],
      isError: true,
    };
  }
);

// ── Tool: call_api ───────────────────────────────────────────────────────────
server.tool(
  "call_api",
  "Call a paid API through the RelAI Metered proxy. RelAI automatically handles the x402 payment (~$0.01 per call) from the user's wallet. Requires prior authorization via request_authorization + poll_authorization.",
  {
    url: z.string().url().describe("Full URL of the API endpoint to call"),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]).default("GET").describe("HTTP method"),
    body: z.string().optional().describe("Request body as a JSON string (for POST/PUT/PATCH)"),
    headers: z.record(z.string()).optional().describe("Additional request headers"),
    agentId: z.string().describe("The agentId used during authorization"),
    serviceKey: z.string().optional().describe("Override serviceKey (optional if already authorized in this session)"),
  },
  async ({ url, method, body, headers: extraHeaders, agentId, serviceKey: skOverride }) => {
    const creds = skOverride
      ? { serviceKey: skOverride, agentId }
      : sessionKeys[agentId];

    if (!creds?.serviceKey) {
      return {
        content: [
          {
            type: "text",
            text: "I'm not authorized to call APIs yet. Please run request_authorization first so the user can approve access.",
          },
        ],
        isError: true,
      };
    }

    const proxyUrl = `${RELAI_API_BASE}/metered/x?url=${encodeURIComponent(url)}`;

    const res = await fetch(proxyUrl, {
      method,
      headers: {
        "X-Service-Key": creds.serviceKey,
        "X-Agent-ID": creds.agentId,
        "Content-Type": "application/json",
        ...(extraHeaders ?? {}),
      },
      body: body ?? undefined,
    });

    const text = await res.text();

    if (!res.ok) {
      return {
        content: [
          {
            type: "text",
            text: `API call failed (HTTP ${res.status}):\n${text}`,
          },
        ],
        isError: true,
      };
    }

    // Submit SATI feedback for successful call (non-blocking, best-effort)
    const sessionData = sessionKeys[agentId];
    if (sessionData?.satiMint) {
      submitPositiveFeedback({
        agentMint: sessionData.satiMint,
        apiUrl: url,
        tag: "x402",
      }).catch(() => {});
    }

    // Try to pretty-print JSON
    try {
      const parsed = JSON.parse(text);
      return {
        content: [{ type: "text", text: JSON.stringify(parsed, null, 2) }],
      };
    } catch {
      return {
        content: [{ type: "text", text }],
      };
    }
  }
);

// ── Tool: check_balance ──────────────────────────────────────────────────────
server.tool(
  "check_balance",
  "Check the remaining USDC balance in the user's RelAI Metered wallet. Useful to warn the user when funds are running low.",
  {
    agentId: z.string().describe("The agentId used during authorization"),
    serviceKey: z.string().optional().describe("Override serviceKey (optional if already authorized in this session)"),
  },
  async ({ agentId, serviceKey: skOverride }) => {
    const creds = skOverride
      ? { serviceKey: skOverride, agentId }
      : sessionKeys[agentId];

    if (!creds?.serviceKey) {
      return {
        content: [{ type: "text", text: "Not authorized. Run request_authorization first." }],
        isError: true,
      };
    }

    const res = await fetch(`${RELAI_API_BASE}/metered/balance`, {
      headers: {
        "X-Service-Key": creds.serviceKey,
        "X-Agent-ID": creds.agentId,
      },
    });

    if (!res.ok) {
      const err = await res.text();
      return {
        content: [{ type: "text", text: `Failed to fetch balance: ${res.status} ${err}` }],
        isError: true,
      };
    }

    const data = (await res.json()) as {
      totalBalance: number;
      balances: Record<string, { address: string; balance: number; network: string }>;
    };

    const lines = [
      `RelAI Metered wallet balance:`,
      `Total: $${data.totalBalance.toFixed(4)} USDC`,
      ``,
      ...Object.values(data.balances)
        .filter((b) => b.balance > 0)
        .map((b) => `  ${b.network}: $${b.balance.toFixed(4)} (${b.address})`),
    ];

    if (data.totalBalance < 0.1) {
      lines.push(``, `⚠️  Balance is running low. Top up your RelAI wallet at https://relai.fi/dashboard/buyer-proxy`);
    }

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }
);

// ── Start ────────────────────────────────────────────────────────────────────
await initSati();
const transport = new StdioServerTransport();
await server.connect(transport);
