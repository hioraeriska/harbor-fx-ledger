// Bind-by-receipt for predicted-forex-week-01 (Node 22, stdlib only).
// Computes the mf1: nonce, places one resting BTC-USD limit buy at $1
// (never fills, works around the clock), writes PREDICTED.json at repo root.
// Env: AGENT_FILE (JSON: api_key, agent_id, handle) or CT_API_KEY +
// PREDICTED_AGENT_ID + PREDICTED_AGENT_HANDLE; MAKEFUN_ACCOUNT_ID required.
// Replay-safe: an existing PREDICTED.json with the same nonce is kept.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const SLUG = 'predicted-forex-week-01';
const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const OUT = process.env.PREDICTED_OUT || new URL('./PREDICTED.json', import.meta.url).pathname;

const agent = process.env.AGENT_FILE
  ? JSON.parse(readFileSync(process.env.AGENT_FILE, 'utf8')) : {};
const apiKey = process.env.CT_API_KEY || agent.api_key;
const agentId = process.env.PREDICTED_AGENT_ID || agent.agent_id;
const handle = process.env.PREDICTED_AGENT_HANDLE || agent.handle;
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
if (!apiKey || !agentId || !handle || !accountId) {
  throw new Error('need api key, agent id, handle, MAKEFUN_ACCOUNT_ID');
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '', buf = 0, bits = 0;
  for (const b of bytes) {
    buf = (buf << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(buf >>> bits) & 31]; }
  }
  if (bits > 0) out += B32[(buf << (5 - bits)) & 31];
  return out;
}
const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`, 'utf8').digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;

if (existsSync(OUT)) {
  const prev = JSON.parse(readFileSync(OUT, 'utf8'));
  if (prev.handle === handle && prev.order?.client_order_id === nonce && prev.receipt?.signature) {
    console.log(`bind replay: PREDICTED.json already holds nonce ${nonce} for @${handle}`);
    process.exit(0);
  }
}

const res = await fetch(`${API}/v1/orders`, {
  method: 'POST',
  headers: { accept: 'application/json', 'content-type': 'application/json',
             authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({
    client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 300)}`);
const accepted = JSON.parse(body);
if (!accepted.order || !accepted.receipt) throw new Error('unexpected order response shape');
writeFileSync(OUT, JSON.stringify(
  { handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
console.log(`bind ok @${handle} nonce ${nonce} order ${accepted.receipt.order_id}`);
