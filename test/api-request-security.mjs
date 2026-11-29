import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Run after npm run build. Loopback fixtures only: no external network requests
// and no real credentials are used.
const server = fileURLToPath(new URL('../build/index.js', import.meta.url));
const KEY = 'offline-test-only';

async function listen(handler) {
  const requests = [];
  const srv = http.createServer((req, res) => { requests.push({ url: req.url, key: req.headers['x-api-key'] }); handler(req, res); });
  await new Promise((done) => srv.listen(0, '127.0.0.1', done));
  return { requests, origin: `http://127.0.0.1:${srv.address().port}`, port: srv.address().port, close: () => { srv.closeAllConnections(); srv.close(); } };
}

async function withClient(env, run) {
  const client = new Client({ name: 'offline-request-regression', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { BILLBOARDBUG_API_KEY: KEY, ...env } }));
  try { return await run(client); } finally { await client.close(); }
}

const text = (result) => result.content[0].text;

test('API key is not forwarded across redirects', { timeout: 30000 }, async () => {
  const other = await listen((req, res) => res.end('{}'));
  // "localhost" is a different origin from the 127.0.0.1 API fixture.
  const api = await listen((req, res) => { res.writeHead(307, { Location: `http://localhost:${other.port}${req.url}` }); res.end(); });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      const result = await client.callTool({ name: 'list_my_deals', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(text(result), /redirect refused/);
    });
    assert.equal(api.requests.length, 1);
    assert.equal(other.requests.length, 0, 'The redirect target must not be contacted');
  } finally { api.close(); other.close(); }
});

test('unsafe API base URLs are refused before any request', { timeout: 30000 }, async () => {
  for (const [base, pattern] of [
    ['http://offline.invalid', /must use https/],
    ['ftp://offline.invalid', /must use https/],
    ['https://user:secret@offline.invalid', /must not contain credentials/],
    ['https://offline.invalid/?x=1', /must not contain credentials/],
    ['not a url', /not a valid URL/],
  ]) {
    await withClient({ BILLBOARDBUG_API_BASE: base }, async (client) => {
      const result = await client.callTool({ name: 'list_my_deals', arguments: {} });
      assert.equal(result.isError, true, base);
      assert.match(text(result), pattern, base);
      assert(!text(result).includes('secret'));
    });
  }
});

test('error output never echoes the API key', { timeout: 30000 }, async () => {
  const api = await listen((req, res) => { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end(`bad key ${req.headers['x-api-key']}`); });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      const result = await client.callTool({ name: 'list_my_deals', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(text(result), /HTTP 400 bad key \[redacted\]/);
      assert(!text(result).includes(KEY));
    });
    await withClient({ BILLBOARDBUG_API_BASE: api.origin, BILLBOARDBUG_API_KEY: 'offline\ntest-only' }, async (client) => {
      const before = api.requests.length;
      const result = await client.callTool({ name: 'list_my_deals', arguments: {} });
      assert.equal(result.isError, true);
      assert(!text(result).includes('test-only'));
      assert.equal(api.requests.length, before);
    });
  } finally { api.close(); }
});

test('requests time out instead of hanging', { timeout: 30000 }, async () => {
  const api = await listen(() => { /* never respond */ });
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin, BILLBOARDBUG_HTTP_TIMEOUT_MS: '300' }, async (client) => {
      const result = await client.callTool({ name: 'list_my_deals', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(text(result), /timed out/);
    });
  } finally { api.close(); }
});

test('invalid tool arguments are rejected before any request', { timeout: 30000 }, async () => {
  const api = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"offline-fixture"}'); });
  const closed = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((day) => [day, 'closed']));
  const deal = { title: 't', description: 'd', businessName: 'b', address: 'a', lat: 10, lng: 20, imageId: 'offline.jpg', hours: '24/7' };
  try {
    await withClient({ BILLBOARDBUG_API_BASE: api.origin }, async (client) => {
      for (const [name, args] of [
        ['create_deal', { ...deal, lat: 90.5 }],
        ['create_deal', { ...deal, lng: -181 }],
        ['create_deal', { ...deal, hours: { ...closed, monday: { open: '99:99', close: '17:00' } } }],
        ['create_deal', { ...deal, hours: { ...closed, monday: { open: '09:00', close: '24:01' } } }],
        ['generate_image', { prompt: 'p', width: -5 }],
        ['generate_image', { prompt: 'p', height: 100000000 }],
        ['create_chirp', {}],
        ['create_chirp', { text: '   ' }],
        ['update_chirp', { id: '01a14386-bdcb-716d-9671-dc27ba48f601' }],
      ]) {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} should be refused`);
      }
      assert.equal(api.requests.length, 0, 'Rejected input must not reach the API');
      for (const [name, args] of [
        ['create_deal', { ...deal, hours: { ...closed, monday: { open: '09:00', close: '24:00' } } }],
        ['create_chirp', { text: 'hello' }],
      ]) {
        const before = api.requests.length;
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, text(result));
        assert.equal(api.requests.length, before + 1);
        assert.equal(api.requests.at(-1).key, KEY);
      }
    });
  } finally { api.close(); }
});
