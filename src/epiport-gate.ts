import { createHmac, randomUUID } from "node:crypto";

export interface McpGateRequest {
  action: string;
  route: string;
  metadata?: Record<string, string>;
}

interface GateDecision {
  allowed: boolean;
  gated: boolean;
  outcome: "ALLOWED" | "REFUSED" | "FAILED" | "NOT_GATED";
  receiptId?: string;
  reference?: string;
  reason?: string;
  signature?: string;
}

const DEFAULT_GATE_TIMEOUT_MS = 5_000;

export function isMcpGateEnforced(): boolean {
  return process.env.EPIPORT_GATE_ENFORCE_MCP?.trim().toLowerCase() === "true";
}

function resolveGateConfig(): { origin: string; secret: string; accountId: string } {
  const rawUrl = process.env.EPIPORT_GATE_URL?.trim();
  if (!rawUrl) {
    throw new Error("NO_GATE_URL");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("INVALID_GATE_URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("GATE_URL_NOT_ALLOWED");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("GATE_URL_NOT_ALLOWED");
  }
  const secret = process.env.EPIPORT_GATE_SHARED_SECRET?.trim();
  if (!secret) {
    throw new Error("MISSING_GATE_SECRET");
  }
  const accountId = process.env.EPIPORT_GATE_ACCOUNT_ID?.trim() || "00000000-0000-0000-0000-000000000000";
  const systemAccountId = process.env.EPIPORT_GATE_SYSTEM_ACCOUNT_ID?.trim();
  if (systemAccountId && accountId.toLowerCase() === systemAccountId.toLowerCase()) {
    throw new Error("SYSTEM_ACCOUNT_RESERVED");
  }
  return { origin: url.origin + url.pathname.replace(/\/+$/, ""), secret, accountId };
}

function signBody(secret: string, unixSeconds: number, bodyText: string): string {
  const mac = createHmac("sha256", secret).update(`${unixSeconds}.${bodyText}`, "utf8").digest("hex");
  return `t=${unixSeconds},v1=${mac}`;
}

function scrubSecret(msg: string, secret?: string): string {
  return secret ? msg.split(secret).join("[redacted]") : msg;
}

async function postGate(
  origin: string,
  path: string,
  secret: string,
  payload: unknown,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const bodyText = JSON.stringify(payload);
  const unixSeconds = Math.floor(Date.now() / 1000);
  const sig = signBody(secret, unixSeconds, bodyText);
  const res = await fetch(origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Billboardbug-Signature": sig,
    },
    body: bodyText,
    redirect: "manual",
    signal: AbortSignal.timeout(DEFAULT_GATE_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error("GATE_REDIRECT_REFUSED");
  }
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

async function recordReceipt(
  origin: string,
  secret: string,
  accountId: string,
  clientActionId: string,
  req: McpGateRequest,
  decision: GateDecision,
  outcome: "ALLOWED" | "REFUSED" | "FAILED",
  detail?: string,
): Promise<string | undefined> {
  try {
    const resp = await postGate(origin, "/v1/gate/receipt", secret, {
      accountId,
      category: "mcp",
      action: req.action,
      route: req.route,
      clientActionId,
      decisionReceiptId: decision.receiptId,
      outcome,
      detail,
      metadata: req.metadata ?? {},
    });
    if (resp.status >= 200 && resp.status < 300 && typeof resp.data?.receiptId === "string") {
      return resp.data.receiptId;
    }
  } catch {
    // Best-effort receipt write; caller handles primary outcome.
  }
  return decision.receiptId;
}

export async function executeGatedMcpAction<T>(
  req: McpGateRequest,
  execute: () => Promise<T>,
): Promise<T> {
  if (!isMcpGateEnforced()) {
    return execute();
  }

  let origin: string;
  let secret: string;
  let accountId: string;
  try {
    ({ origin, secret, accountId } = resolveGateConfig());
  } catch (e) {
    const reason = e instanceof Error ? e.message : "GATE_CONFIG_ERROR";
    throw new Error(`Action refused by Epiport Security gate (FAILED: ${reason})`);
  }

  const clientActionId = randomUUID();
  let decision: GateDecision;
  try {
    const resp = await postGate(origin, "/v1/gate/decide", secret, {
      accountId,
      category: "mcp",
      action: req.action,
      route: req.route,
      clientActionId,
      metadata: req.metadata ?? {},
    });
    const d = resp.data;
    if (
      resp.status === 200 &&
      d?.allowed === true &&
      d?.gated === false &&
      String(d?.outcome ?? "").toUpperCase() === "NOT_GATED" &&
      accountId !== "00000000-0000-0000-0000-000000000000"
    ) {
      decision = {
        allowed: true,
        gated: false,
        outcome: "NOT_GATED",
        reason: typeof d.reason === "string" ? d.reason : "NO_EPIPORT_SETUP",
      };
    } else if (resp.status === 200 && d?.allowed === true && String(d?.outcome ?? "").toUpperCase() === "ALLOWED") {
      decision = {
        allowed: true,
        gated: true,
        outcome: "ALLOWED",
        receiptId: typeof d.receiptId === "string" ? d.receiptId : undefined,
        signature: typeof d.signature === "string" ? d.signature : undefined,
      };
    } else if (resp.status === 403 || resp.status === 200) {
      decision = {
        allowed: false,
        gated: true,
        outcome: "REFUSED",
        receiptId: typeof d?.receiptId === "string" ? d.receiptId : undefined,
        reference: typeof d?.reference === "string" ? d.reference : undefined,
        reason: typeof d?.reason === "string" ? d.reason : "GATE_REFUSED",
      };
    } else {
      decision = {
        allowed: false,
        gated: true,
        outcome: "FAILED",
        reason: `GATE_HTTP_${resp.status}`,
      };
    }
  } catch (e) {
    const reason = scrubSecret(e instanceof Error ? e.message : String(e), secret);
    throw new Error(`Action refused by Epiport Security gate (FAILED: ${reason})`);
  }

  if (!decision.allowed) {
    const failOutcome: "REFUSED" | "FAILED" = decision.outcome === "FAILED" ? "FAILED" : "REFUSED";
    const receiptId = decision.receiptId || await recordReceipt(origin, secret, accountId, clientActionId, req, decision, failOutcome, decision.reason);
    const parts = [
      `outcome=${decision.outcome}`,
      receiptId ? `receiptId=${receiptId}` : "",
      decision.reference ? `reference=${decision.reference}` : "",
      decision.reason ? `reason=${decision.reason}` : "",
    ].filter(Boolean);
    throw new Error(`Action refused by Epiport Security gate (${parts.join(", ")})`);
  }

  if (!decision.gated && decision.outcome === "NOT_GATED") {
    console.error(
      `[epiport-gate] pass-through (NOT GATED): account ${accountId} has no Epiport Security configured (${decision.reason ?? "NO_EPIPORT_SETUP"}) for ${req.action} on ${req.route}; executing without ALLOWED receipt`,
    );
    return await execute();
  }

  try {
    const result = await execute();
    await recordReceipt(origin, secret, accountId, clientActionId, req, decision, "ALLOWED");
    return result;
  } catch (e) {
    const detail = e instanceof Error ? e.name : "Error";
    await recordReceipt(origin, secret, accountId, clientActionId, req, decision, "FAILED", detail);
    throw e;
  }
}
