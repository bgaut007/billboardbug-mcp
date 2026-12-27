import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Item 13 (Option A): update_deal surfaces the API's readable PASS_REQUIRED refusal; other tools unchanged.
const server = fileURLToPath(new URL('../build/index.js', import.meta.url));
const KEY = 'offline-test-only';
const ID = '11111111-1111-4111-8111-111111111111';
const deal = { storefrontId: ID, billboardId: ID, title: 'T', description: 'D', businessName: 'B', address: 'A', lat: 1, lng: 2, imageId: 'x.png', hours: '24/7' };

async function listen(handler) {
  const requests = [];
  const srv = http.createServer((req, res) => { requests.push({ url: req.url, method: req.method }); handler(req, res); });
  await new Promise((done) => srv.listen(0, '127.0.0.1', done));
  return { requests, origin: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

async function withClient(env, run) {
  const client = new Client({ name: 'offline-item13', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { BILLBOARDBUG_API_KEY: KEY, ...env } }));
  try { return await run(client); } finally { await client.close(); }
}
const text = (r) => r.content[0].text;

test('update_deal reports the readable PASS_REQUIRED buy-a-pass refusal', { timeout: 30000 }, async () => {
  const api = await listen((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'PASS_REQUIRED', message: 'PASS_REQUIRED: this API key or agent call needs an active Epiport Security pass. Buy a pass at billboardbug.com.' }));
  });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      const r = await client.callTool({ name: 'update_deal', arguments: deal });
      assert.equal(r.isError, true);
      assert.match(text(r), /PASS_REQUIRED/);
      assert.match(text(r), /Buy a pass at billboardbug\.com/);
      assert(!text(r).includes(KEY));
    });
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].method, 'PUT');
  } finally { api.close(); }
});

test('update_deal passes through other errors unchanged and succeeds when the API allows', { timeout: 30000 }, async () => {
  let status = 400;
  const api = await listen((req, res) => {
    if (status === 200) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Billboard not found' }));
  });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      const r = await client.callTool({ name: 'update_deal', arguments: deal });
      assert.equal(r.isError, true);
      assert.match(text(r), /Billboard not found/);
      assert.doesNotMatch(text(r), /PASS_REQUIRED/);
      status = 200;
      const ok = await client.callTool({ name: 'update_deal', arguments: deal });
      assert.notEqual(ok.isError, true);
      assert.match(text(ok), /"ok": true/);
    });
  } finally { api.close(); }
});

test('create_chirp refusal is not rewritten by the update_deal change', { timeout: 30000 }, async () => {
  const api = await listen((req, res) => { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'PASS_REQUIRED' })); });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      const r = await client.callTool({ name: 'create_chirp', arguments: { text: 'hello' } });
      assert.equal(r.isError, true);
      assert.match(text(r), /HTTP 403/);
    });
  } finally { api.close(); }
});
