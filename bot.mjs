// Harbor FX Ledger — live forex bot for predicted-forex-week-01 (Node 22, stdlib only).
//
// Strategy (chosen by walk-forward backtest on 30d Kraken hourly closes):
// slow trend per pair — EMA48 vs EMA240 gap plus 240h momentum, both
// normalised by 72h realised volatility, squashed with tanh. Fast hourly
// trend whipsawed badly in the sample (MPPM < -3 at 4x gross); the slow
// version with a wide deadband was the least-bad and churned ~30x equity
// over 25 trading days instead of ~480x. Targets are vol-scaled signed
// notionals: per-pair cap 2.4x equity, portfolio gross cap 8x equity
// (FX buying power is 20x; margin ~5% majors / 10% others, so 8x gross
// keeps a wide buffer from liquidation, which scores the -100 floor).
// MPPM(gamma=10) punishes daily variance hard, so: wide deadband, a
// per-pair minimum interval between rebalances, no daily flatten/reopen
// (spread churn cost more than it saved in backtest), flatten only
// before the New Year long close and before the final 17:00 NY cut.
// Equity guard: halve targets after a 10% peak drawdown, flatten and
// halt below 55% of starting equity.
//
// Prices: Kraken public API (ticker mid + hourly OHLC seed). Orders go to
// predicted.gg POST /v1/orders, asset_class "fx", tagged mf1.<commit8>.<n>,
// each order at most 24% of equity notional (rule cap is 25%).
//
// Env: CT_API_KEY or AGENT_FILE (JSON with api_key), RACE_COMMIT8,
// BOT_STATE (state path), POLL_SEC (default 60), DRY=1 (no orders),
// ONCE=1 (single tick).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const POLL_SEC = Math.max(20, Number(process.env.POLL_SEC) || 60);
const DRY = process.env.DRY === '1';
const ONCE = process.env.ONCE === '1';

const GROSS_CAP = 8.0;      // x equity, all pairs summed absolute
const PER_PAIR_CAP = 2.4;   // x equity
const DEADBAND = 0.55;      // x equity, min |delta| to trade a pair
const ORDER_CAP = 0.24;     // x equity per order (rule: 0.25)
const MIN_INTERVAL_MS = 3 * 3600 * 1000;
const START_EQUITY = 100000;

// predicted symbol -> Kraken pair for prices
const UNIVERSE = [
  ['EUR-USD.KRAKEN', 'EURUSD'],
  ['GBP-USD.KRAKEN', 'GBPUSD'],
  ['AUD-USD.KRAKEN', 'AUDUSD'],
  ['USD-CAD.KRAKEN', 'USDCAD'],
  ['USD-CHF.KRAKEN', 'USDCHF'],
  ['USD-JPY.MASSIVE_FX', 'USDJPY'],
  ['EUR-GBP.MASSIVE_FX', 'EURGBP'],
  ['EUR-JPY.MASSIVE_FX', 'EURJPY'],
];

function apiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY.trim();
  if (process.env.AGENT_FILE) {
    return JSON.parse(readFileSync(process.env.AGENT_FILE, 'utf8')).api_key;
  }
  throw new Error('set CT_API_KEY or AGENT_FILE');
}
const KEY = apiKey();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let state = { seq: Math.floor(Date.now() / 1000), lastTrade: {}, peak: START_EQUITY,
              halted: false, fills: 0, orders: 0 };
if (existsSync(STATE_PATH)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; } catch {}
}
function saveState() {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
}
function log(...a) { console.log(new Date().toISOString(), ...a); }

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
function api(path, init = {}) {
  return fetchJson(API + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json',
               authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
}

// --- New York market clock -------------------------------------------------
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
  weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false });
function nyNow(d = new Date()) {
  const p = Object.fromEntries(nyFmt.formatToParts(d).map(x => [x.type, x.value]));
  return { wd: p.weekday, date: `${p.year}-${p.month}-${p.day}`,
           mins: Number(p.hour) * 60 + Number(p.minute) };
}
// Returns 'open' | 'pause' | 'closed' | 'flatten' | 'done'
function marketPhase() {
  const { wd, date, mins } = nyNow();
  if (date === '2027-01-04' && mins >= 17 * 60) return 'done';
  if (date === '2026-12-31' && mins >= 16 * 60 + 30 && mins < 16 * 60 + 55) return 'flatten';
  if (date === '2027-01-04' && mins >= 16 * 60 + 30 && mins < 16 * 60 + 55) return 'flatten';
  if (wd === 'Sat') return 'closed';
  if (wd === 'Sun' && mins < 17 * 60) return 'closed';
  if (wd === 'Fri' && mins >= 17 * 60) return 'closed';
  if (date === '2027-01-01') return 'closed';
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return 'pause';
  return 'open';
}

// --- Prices + signal -------------------------------------------------------
const closes = new Map(); // kraken pair -> hourly closes, oldest first
async function seedCloses() {
  for (const [, kp] of UNIVERSE) {
    const doc = await fetchJson(
      `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${kp}&interval=60`);
    const key = Object.keys(doc.result).find(k => k !== 'last');
    closes.set(kp, doc.result[key].map(r => Number(r[4])));
  }
  log('seeded hourly closes', [...closes.values()].map(v => v.length).join(','));
}
async function tickerMids() {
  const pairs = UNIVERSE.map(([, kp]) => kp).join(',');
  const doc = await fetchJson(
    `https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${pairs}`);
  const mids = new Map();
  for (const [, kp] of UNIVERSE) {
    const t = doc.result[`${kp.slice(0, 3)}/${kp.slice(3)}`];
    if (t) mids.set(kp, (Number(t.a[0]) + Number(t.b[0])) / 2);
  }
  return mids;
}
function ema(xs, span) {
  const a = 2 / (span + 1);
  let v = xs[0];
  for (let i = 1; i < xs.length; i++) v = a * xs[i] + (1 - a) * v;
  return v;
}
// Signed conviction in (-1, 1) from slow trend + momentum, vol-normalised.
function signal(kp) {
  const xs = closes.get(kp);
  if (!xs || xs.length < 300) return 0;
  const rets = [];
  for (let i = xs.length - 72; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) || 1e-6;
  const last = xs[xs.length - 1];
  const trend = (ema(xs, 48) - ema(xs, 240)) / last / (vol * Math.sqrt(240));
  const mom = Math.log(last / xs[xs.length - 241]) / (vol * Math.sqrt(240));
  return Math.tanh(1.6 * (0.6 * trend + 0.4 * mom));
}
// USD value of one base unit.
function unitUsd(symbol, price, mids) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  if (base === 'EUR') return mids.get('EURUSD');
  if (base === 'GBP') return mids.get('GBPUSD');
  if (base === 'AUD') return mids.get('AUDUSD');
  throw new Error(`no USD conversion for ${symbol}`);
}

async function placeOrder(symbol, deltaNotional, price, mids, equity) {
  const chunk = Math.sign(deltaNotional) *
    Math.min(Math.abs(deltaNotional), ORDER_CAP * equity);
  const unit = unitUsd(symbol, price, mids);
  let qty = Math.abs(chunk) / unit;
  qty = symbol.endsWith('.MASSIVE_FX') ? Math.floor(qty) : Math.floor(qty * 100) / 100;
  if (!(qty > 0)) return false;
  state.seq += 1;
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.seq}`,
    symbol, asset_class: 'fx',
    side: chunk > 0 ? 'buy' : 'sell',
    type: 'market', qty: String(qty), time_in_force: 'gtc',
  };
  if (DRY) { log('DRY order', JSON.stringify(body)); return true; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.orders += 1;
  const status = accepted.order?.status || 'accepted';
  if (status === 'filled' || accepted.order?.filled_qty) state.fills += 1;
  log('order', body.client_order_id, body.side, qty, symbol, 'status', status,
      'filled_qty', accepted.order?.filled_qty ?? '?');
  saveState();
  return true;
}

// predicted.gg re-checks its pair list daily; a delisted pair can only be
// reduced. Refresh the live list every 6h and only open/add on listed pairs.
let listed = null;
let listedAt = 0;
async function refreshListed() {
  if (listed && Date.now() - listedAt < 6 * 3600 * 1000) return;
  try {
    const doc = await api('/v1/instruments?asset_class=fx');
    const items = doc.items || doc.instruments || [];
    if (items.length) {
      listed = new Set(items.map(i => String(i.symbol)));
      listedAt = Date.now();
      log('instruments listed', [...listed].join(','));
    }
  } catch (err) {
    log('instruments refresh failed, keeping previous list:', err.message);
  }
}

async function tick() {
  const phase = marketPhase();
  if (phase === 'closed' || phase === 'pause' || phase === 'done') {
    log('market', phase, 'idle');
    return;
  }
  await refreshListed();
  const [account, posList, mids] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), tickerMids(),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  state.peak = Math.max(state.peak, equity);
  const positions = new Map((posList.items || []).map(p => [String(p.symbol), Number(p.qty)]));

  // Append the live mid as a pseudo-hourly close at most once per hour.
  const hourMark = Math.floor(Date.now() / 3600000);
  if (state.lastHour !== hourMark) {
    for (const [, kp] of UNIVERSE) {
      const arr = closes.get(kp);
      if (arr && mids.has(kp)) { arr.push(mids.get(kp)); if (arr.length > 720) arr.shift(); }
    }
    state.lastHour = hourMark;
  }

  let scale = 1;
  if (equity < 0.55 * START_EQUITY) state.halted = true;
  else if (equity < 0.90 * state.peak) scale = 0.5;

  const targets = new Map();
  let gross = 0;
  for (const [symbol, kp] of UNIVERSE) {
    const delisted = listed && !listed.has(symbol);
    const t = (phase === 'flatten' || state.halted || delisted)
      ? 0 : signal(kp) * PER_PAIR_CAP * equity * scale;
    targets.set(symbol, t);
    gross += Math.abs(t);
  }
  if (gross > GROSS_CAP * equity) {
    const f = GROSS_CAP * equity / gross;
    for (const [s, t] of targets) targets.set(s, t * f);
  }

  let grossNow = 0;
  for (const [symbol, kp] of UNIVERSE) {
    const price = mids.get(kp);
    if (!price) { log(symbol, 'no price, skip'); continue; }
    const unit = unitUsd(symbol, price, mids);
    const current = (positions.get(symbol) || 0) * unit;
    grossNow += Math.abs(current);
    const delta = targets.get(symbol) - current;
    const urgent = phase === 'flatten' || state.halted || Math.abs(delta) >= 1.2 * equity;
    const since = Date.now() - (state.lastTrade[symbol] || 0);
    if (Math.abs(delta) < DEADBAND * equity && !(urgent && Math.abs(delta) > 0.01 * equity)) continue;
    if (!urgent && since < MIN_INTERVAL_MS) continue;
    try {
      if (await placeOrder(symbol, delta, price, mids, equity)) {
        state.lastTrade[symbol] = Date.now();
      }
    } catch (err) {
      log(symbol, 'order refused:', err.message);
    }
  }
  log('tick equity', equity.toFixed(2), 'grossNow', (grossNow / equity).toFixed(2) + 'x',
      'phase', phase, 'scale', scale, 'halted', state.halted,
      'orders', state.orders, 'fillsSeen', state.fills);
  saveState();
}

await seedCloses();
log('harbor-fx-ledger bot start commit8', COMMIT8, 'dry', DRY, 'seq', state.seq);
while (true) {
  try { await tick(); } catch (err) { log('tick error:', err.message); }
  if (ONCE) break;
  await new Promise(r => setTimeout(r, POLL_SEC * 1000));
}
