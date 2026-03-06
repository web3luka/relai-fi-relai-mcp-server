/**
 * SATI integration — optional on-chain agent identity + reputation.
 *
 * Requires SATI_PAYER_KEYPAIR env var (base58 or JSON byte array) to activate.
 * If not set, all functions are no-ops and the MCP server works normally without SATI.
 */
import { Sati, Outcome, createSatiUploader, address } from "@cascade-fyi/sati-sdk";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import bs58 from "bs58";

let _sati: Sati | null = null;
let _payer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>> | null = null;

export async function initSati(): Promise<void> {
  const raw = process.env.SATI_PAYER_KEYPAIR;
  if (!raw) return; // SATI is optional — skip silently

  try {
    let bytes: Uint8Array;
    if (raw.startsWith("[")) {
      bytes = new Uint8Array(JSON.parse(raw));
    } else {
      bytes = bs58.decode(raw);
    }
    _payer = await createKeyPairSignerFromBytes(bytes);
    _sati = new Sati({ network: "mainnet" });
    console.error("[SATI] Initialized — payer ready");
  } catch (e) {
    console.error("[SATI] Failed to initialize (check SATI_PAYER_KEYPAIR):", e);
  }
}

export function satiEnabled(): boolean {
  return _sati !== null && _payer !== null;
}

/**
 * Register or update a SATI agent identity NFT.
 * Returns the agent mint address or null if SATI is disabled / registration fails.
 */
export async function registerSatiAgent(opts: {
  agentId: string;
  agentName: string;
  network: string;
  label?: string;
}): Promise<string | null> {
  if (!_sati || !_payer) return null;

  try {
    const builder = _sati.createAgentBuilder(
      opts.agentName || opts.agentId,
      `AI agent connected via RelAI. Pays for APIs automatically using x402 on ${opts.network}.`,
      "https://relai.fi/icon.png"
    );

    builder
      .setX402Support(true)
      .setActive(true);

    const result = await builder.register({
      payer: _payer,
      uploader: createSatiUploader(),
    });

    console.error(`[SATI] Agent registered — mint: ${result.mint}, #${result.memberNumber}`);
    return String(result.mint);
  } catch (e) {
    console.error("[SATI] registerAgent failed:", e);
    return null;
  }
}

/**
 * Submit positive feedback for a SATI agent after a successful API call.
 * No-op if SATI is disabled or mint is unknown.
 */
export async function submitPositiveFeedback(opts: {
  agentMint: string;
  apiUrl: string;
  tag?: string;
}): Promise<void> {
  if (!_sati || !_payer) return;

  try {
    await _sati.giveFeedback({
      payer: _payer,
      agentMint: address(opts.agentMint),
      outcome: Outcome.Positive,
      tag1: opts.tag ?? "x402",
      tag2: "relai",
      endpoint: opts.apiUrl,
      message: "Successful API call via RelAI Metered proxy",
    });
    console.error(`[SATI] Feedback submitted for ${opts.agentMint}`);
  } catch (e) {
    // Non-fatal — don't surface to agent
    console.error("[SATI] giveFeedback failed:", e);
  }
}
