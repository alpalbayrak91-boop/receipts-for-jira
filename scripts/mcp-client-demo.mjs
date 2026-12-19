#!/usr/bin/env node
// Minimal external MCP client for the Receipts for Jira rovo:mcp module.
// Uses the official MCP TypeScript SDK and OAuth 2.1 (dynamic client registration).
//
//   node scripts/mcp-client-demo.mjs ISSUE-KEY [ISSUE-KEY...]
//
// Env:
//   RECEIPTS_APP_ID   Forge app id UUID (default: this repo's app id)
//   MCP_STATE_DIR     where OAuth client info and tokens are kept (default: ./.mcp-state, git-ignored)
//   MCP_TRANSCRIPT    file to write the JSON transcript to (default: stdout only)
//
// On first run it prints an authorization URL. Open it in a browser, pick the
// site where the app is installed and approve. The browser is redirected to
// http://localhost:8976/callback, which this script serves.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';

const APP_ID = process.env.RECEIPTS_APP_ID || '50108e6f-ea2c-4009-be0b-21cac661310c';
const SERVER = new URL(`https://mcp.atlassian.com/forge/${APP_ID}`);
const PORT = 8976;
const REDIRECT = `http://localhost:${PORT}/callback`;
const STATE_DIR = process.env.MCP_STATE_DIR || path.resolve('.mcp-state');
fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
const file = (n) => path.join(STATE_DIR, n);
const readJson = (n) => (fs.existsSync(file(n)) ? JSON.parse(fs.readFileSync(file(n), 'utf8')) : undefined);
const writeJson = (n, v) => fs.writeFileSync(file(n), JSON.stringify(v), { mode: 0o600 });

const provider = {
  get redirectUrl() {
    return REDIRECT;
  },
  get clientMetadata() {
    return {
      client_name: 'Receipts for Jira demo MCP client',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  },
  clientInformation: () => readJson('client.json'),
  saveClientInformation: (info) => writeJson('client.json', info),
  tokens: () => readJson('tokens.json'),
  saveTokens: (t) => writeJson('tokens.json', t),
  saveCodeVerifier: (v) => fs.writeFileSync(file('verifier'), v, { mode: 0o600 }),
  codeVerifier: () => fs.readFileSync(file('verifier'), 'utf8'),
  redirectToAuthorization: (url) => {
    fs.writeFileSync(file('authorize-url.txt'), url.toString());
    console.error(`\nOpen this URL to authorize:\n${url.toString()}\n`);
  },
};

function waitForCode() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${PORT}`);
      if (u.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(code ? '<h3>Receipts MCP client authorized. You can close this tab.</h3>' : `<h3>Authorization failed: ${err}</h3>`);
      server.close();
      code ? resolve(code) : reject(new Error(err || 'no code'));
    });
    server.listen(PORT, '127.0.0.1');
    setTimeout(() => {
      server.close();
      reject(new Error('Timed out waiting for authorization.'));
    }, 10 * 60 * 1000);
  });
}

async function connect() {
  const client = new Client({ name: 'receipts-demo-client', version: '1.0.0' });
  let transport = new StreamableHTTPClientTransport(SERVER, { authProvider: provider });
  try {
    await client.connect(transport);
    return client;
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
    const code = await waitForCode();
    await transport.finishAuth(code);
    transport = new StreamableHTTPClientTransport(SERVER, { authProvider: provider });
    await client.connect(transport);
    return client;
  }
}

const keys = process.argv.slice(2);
const transcript = { server: SERVER.toString(), at: new Date().toISOString(), steps: [] };
const client = await connect();
const tools = await client.listTools();
transcript.steps.push({ request: 'tools/list', response: tools.tools.map((t) => ({ name: t.name, description: t.description })) });
console.log('Tools:', tools.tools.map((t) => t.name).join(', '));

const find = (part) => tools.tools.find((t) => t.name.replace(/_/g, '-').includes(part));
const auditTool = find('audit-issue');
const receiptTool = find('get-receipt');
for (const key of keys) {
  for (const tool of [auditTool, receiptTool].filter(Boolean)) {
    const out = await client.callTool({ name: tool.name, arguments: { issueKey: key } });
    transcript.steps.push({ request: `tools/call ${tool.name}`, arguments: { issueKey: key }, response: out });
    const text = (out.content || []).map((c) => c.text || '').join('\n');
    console.log(`\n== ${tool.name} ${key} ==\n${text.slice(0, 1500)}`);
  }
}
if (process.env.MCP_TRANSCRIPT) fs.writeFileSync(process.env.MCP_TRANSCRIPT, JSON.stringify(transcript, null, 2));
await client.close();
