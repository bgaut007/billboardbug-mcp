import { executeGatedMcpAction } from "../build/epiport-gate.js";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SF_ID = "11111111-1111-4111-8111-111111111111";
const BB_ID = "22222222-2222-4222-8222-222222222222";
const POST_ID = "33333333-3333-4333-8333-333333333333";

const DEAL_ARGS = {
  title: "Free Coffee",
  description: "One free coffee",
  businessName: "Joe Coffee",
  address: "100 Main St",
  lat: 39.96,
  lng: -82.99,
  imageId: "img-1",
  hours: "24/7",
};

const FIVE_TOOLS = [
  { name: "create_deal", action: "mcp.create_deal", args: DEAL_ARGS },
  { name: "update_deal", action: "mcp.update_deal", args: { storefrontId: SF_ID, billboardId: BB_ID, ...DEAL_ARGS } },
  { name: "upload_media", action: "mcp.upload_media", args: { category: "billboard-image", base64Data: TINY_PNG_B64, fileName: "pixel.png" } },
  { name: "create_chirp", action: "mcp.create_chirp", args: { text: "Hello world" } },
  { name: "update_chirp", action: "mcp.update_chirp", args: { id: POST_ID, text: "Updated" } },
];

async function startServer(handler) {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  return { server: srv, url: `http://127.0.0.1:${port}` };
}

async function withClient(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["build/index.js"],
    env: { ...process.env, BILLBOARDBUG_API_KEY: "test-key-123", ...env },
  });
  const client = new Client({ name: "item9-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

test("all 5 MCP publishing tools are unchanged and never call gate when EPIPORT_GATE_ENFORCE_MCP is off", async () => {
  const apiHits = [];
  const gateHits = [];
  const api = await startServer((req, _body, res) => {
    apiHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: "resp-1" }));
  });
  const gate = await startServer((req, _body, res) => {
    gateHits.push(req.url);
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ allowed: false, outcome: "REFUSED" }));
  });

  try {
    await withClient(
      { BILLBOARDBUG_API_BASE: api.url, EPIPORT_GATE_URL: gate.url, EPIPORT_GATE_SHARED_SECRET: "sec-test-1234567890" },
      async (client) => {
        for (const t of FIVE_TOOLS) {
          const out = await client.callTool({ name: t.name, arguments: t.args });
          assert.equal(out.isError ?? false, false, `${t.name} should succeed with flag off`);
        }
      },
    );
    assert.equal(apiHits.length, 5);
    assert.equal(gateHits.length, 0);
  } finally {
    api.server.close();
    gate.server.close();
  }
});

test("all 5 MCP publishing tools check gate first, execute on ALLOW, and write ALLOWED receipt", async () => {
  const events = [];
  const api = await startServer((req, _body, res) => {
    events.push(`api:${req.method}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: "resp-allow" }));
  });
  const gate = await startServer((req, body, res) => {
    const parsed = JSON.parse(body);
    assert.match(String(req.headers["x-billboardbug-signature"] || ""), /^t=\d+,v1=[0-9a-f]{64}$/);
    if (req.url === "/v1/gate/decide") {
      events.push(`decide:${parsed.action}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, outcome: "ALLOWED", receiptId: "rcpt-mcp-1", signature: "sig-1" }));
      return;
    }
    if (req.url === "/v1/gate/receipt") {
      events.push(`receipt:${parsed.action}:${parsed.outcome}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ recorded: true, receiptId: "rcpt-mcp-1", outcome: parsed.outcome }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    await withClient(
      {
        BILLBOARDBUG_API_BASE: api.url,
        EPIPORT_GATE_ENFORCE_MCP: "true",
        EPIPORT_GATE_URL: gate.url,
        EPIPORT_GATE_SHARED_SECRET: "sec-test-1234567890",
      },
      async (client) => {
        for (const t of FIVE_TOOLS) {
          const out = await client.callTool({ name: t.name, arguments: t.args });
          assert.equal(out.isError ?? false, false, `${t.name} should succeed on ALLOW`);
        }
      },
    );
    // For each of the 5 tools: decide -> api -> receipt:ALLOWED
    assert.equal(events.length, 15);
    for (let i = 0; i < FIVE_TOOLS.length; i++) {
      assert.equal(events[i * 3], `decide:${FIVE_TOOLS[i].action}`);
      assert.ok(events[i * 3 + 1].startsWith("api:"));
      assert.equal(events[i * 3 + 2], `receipt:${FIVE_TOOLS[i].action}:ALLOWED`);
    }
  } finally {
    api.server.close();
    gate.server.close();
  }
});

test("all 5 MCP publishing tools refuse with REFUSED receipt and zero API execution when gate refuses", async () => {
  const apiHits = [];
  const gateHits = [];
  const api = await startServer((req, _body, res) => {
    apiHits.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const gate = await startServer((req, body, res) => {
    gateHits.push(JSON.parse(body).action);
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ allowed: false, outcome: "REFUSED", receiptId: "rcpt-mcp-ref-9", reference: "DNRef-MCP-9", reason: "LOCKDOWN" }));
  });

  try {
    await withClient(
      {
        BILLBOARDBUG_API_BASE: api.url,
        EPIPORT_GATE_ENFORCE_MCP: "true",
        EPIPORT_GATE_URL: gate.url,
        EPIPORT_GATE_SHARED_SECRET: "sec-test-1234567890",
      },
      async (client) => {
        for (const t of FIVE_TOOLS) {
          const out = await client.callTool({ name: t.name, arguments: t.args });
          assert.equal(out.isError, true, `${t.name} should error on REFUSED`);
          const text = out.content.map((c) => c.text).join(" ");
          assert.match(text, /REFUSED/);
          assert.match(text, /rcpt-mcp-ref-9/);
          assert.doesNotMatch(text, /sec-test-1234567890/);
        }
      },
    );
    assert.equal(apiHits.length, 0);
    assert.equal(gateHits.length, 5);
  } finally {
    api.server.close();
    gate.server.close();
  }
});

test("MCP gate writes FAILED receipt when API fails and fails closed when gate config is missing", async () => {
  const receipts = [];
  const api = await startServer((_req, _body, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "boom" }));
  });
  const gate = await startServer((req, body, res) => {
    const parsed = JSON.parse(body);
    if (req.url === "/v1/gate/decide") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, outcome: "ALLOWED", receiptId: "rcpt-fail-1" }));
      return;
    }
    receipts.push(parsed.outcome);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ recorded: true, receiptId: "rcpt-fail-1", outcome: parsed.outcome }));
  });

  try {
    await withClient(
      {
        BILLBOARDBUG_API_BASE: api.url,
        EPIPORT_GATE_ENFORCE_MCP: "true",
        EPIPORT_GATE_URL: gate.url,
        EPIPORT_GATE_SHARED_SECRET: "sec-test-1234567890",
      },
      async (client) => {
        const out = await client.callTool({ name: "create_chirp", arguments: { text: "Hello" } });
        assert.equal(out.isError, true);
      },
    );
    assert.deepEqual(receipts, ["FAILED"]);

    // Missing EPIPORT_GATE_URL -> fail closed, zero API call
    await withClient(
      {
        BILLBOARDBUG_API_BASE: api.url,
        EPIPORT_GATE_ENFORCE_MCP: "true",
        EPIPORT_GATE_URL: "",
      },
      async (client) => {
        const out = await client.callTool({ name: "create_chirp", arguments: { text: "Hello" } });
        assert.equal(out.isError, true);
        assert.match(out.content.map((c) => c.text).join(" "), /NO_GATE_URL/);
      },
    );
  } finally {
    api.server.close();
    gate.server.close();
  }
});

test("Rule 1: NOT_GATED pass-through executes action without calling /v1/gate/receipt", async () => {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ allowed: true, gated: false, outcome: "NOT_GATED", reason: "NO_EPIPORT_SETUP" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const origEnv = { ...process.env };
  try {
    process.env.EPIPORT_GATE_ENFORCE_MCP = "true";
    process.env.EPIPORT_GATE_URL = `http://127.0.0.1:${port}`;
    process.env.EPIPORT_GATE_SHARED_SECRET = "mcp-test-secret";
    process.env.EPIPORT_GATE_ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
    let ran = 0;
    const out = await executeGatedMcpAction(
      { action: "mcp.create_chirp", route: "POST /posts" },
      async () => { ran++; return { ok: true }; },
    );
    assert.deepEqual(out, { ok: true });
    assert.equal(ran, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/v1/gate/decide");
  } finally {
    process.env = origEnv;
    srv.close();
  }
});

test("Rule 2: MCP rejects claiming configured EPIPORT_GATE_SYSTEM_ACCOUNT_ID", async () => {
  const origEnv = { ...process.env };
  try {
    process.env.EPIPORT_GATE_ENFORCE_MCP = "true";
    process.env.EPIPORT_GATE_URL = "http://127.0.0.1:18787";
    process.env.EPIPORT_GATE_SHARED_SECRET = "mcp-test-secret";
    process.env.EPIPORT_GATE_SYSTEM_ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    process.env.EPIPORT_GATE_ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let ran = 0;
    await assert.rejects(
      () => executeGatedMcpAction({ action: "mcp.create_chirp", route: "POST /posts" }, async () => { ran++; return {}; }),
      /SYSTEM_ACCOUNT_RESERVED/,
    );
    assert.equal(ran, 0);
  } finally {
    process.env = origEnv;
  }
});
