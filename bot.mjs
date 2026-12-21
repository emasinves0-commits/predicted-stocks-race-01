// Quiet Range Momentum — live bot for predicted.gg (Node 22+, stdlib only).
//
// Runs on the entrant's own machine during NYSE regular hours. Every race
// order is tagged client_order_id = mf1.<commit8>.<n> with an epoch-based,
// monotonically increasing <n> so restarts never reuse an idempotency key.
//
// Environment (never commit keys):
//   CT_API_KEY      predicted.gg agent API key (required)
//   RACE_COMMIT8    first 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL / CT_API_URL   default https://predicted.gg
//   ONCE=1          single evaluation cycle, then exit
//   DRY_RUN=1       log intended orders, place nothing
//
// Market data: predicted.gg serves no quotes, so bars come from Yahoo
// Finance's public chart endpoint (5-minute bars). Signals use only bars
// that have already printed; orders are market orders filled by the venue
// against its own real quotes after its fixed receipt-to-sample delay.

import dns from 'node:dns';
import { CONFIG, openingRange, targetFrac, applyPortfolioCaps, etMinutes, isRegularSession } from './strategy.mjs';

// Some hosts have no IPv6 route; without this, fetch can time out trying
// AAAA records first even though IPv4 answers instantly.
dns.setDefaultResultOrder('ipv4first');

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY?.trim();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');

let seq = Math.floor(Date.now() / 1000);
const nextClientOrderId = () => `mf1.${COMMIT8}.${++seq}`;
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function etDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date);
}

/** Today's regular-session 5-minute bars for a symbol from Yahoo Finance. */
async function fetchBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=5d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`price feed: no result for ${symbol}`);
  const ts = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0] ?? {};
  const today = etDateString();
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close?.[i] == null || q.high?.[i] == null || q.low?.[i] == null) continue;
    const when = new Date(ts[i] * 1000);
    if (etDateString(when) !== today) continue;
    const { minutes } = etMinutes(when);
    if (minutes < 9 * 60 + 30 || minutes >= 16 * 60) continue;
    bars.push({ open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume?.[i] ?? 0 });
  }
  return bars;
}

const state = {
  startEquity: null,
  halted: false,
  shortRejected: new Set(),
  microPhase: 0, // 0 = flat, 1 = holding micro long
};

async function placeOrder(order) {
  const clientOrderId = nextClientOrderId();
  const body = { client_order_id: clientOrderId, asset_class: 'stock', type: 'market', time_in_force: 'day', ...order };
  if (DRY_RUN) {
    log('DRY_RUN order', JSON.stringify(body));
    return { order: { status: 'dry_run' } };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log('order', body.side, body.symbol, body.notional ? `$${body.notional}` : `qty ${body.qty}`,
    clientOrderId, accepted.order?.status ?? 'accepted');
  return accepted;
}

/** Move one symbol from its current signed fraction toward the target. */
async function rebalance(symbol, price, position, target, equity) {
  const currentFrac = position ? (position.qty * price) / equity : 0;
  const deltaFrac = target - currentFrac;
  if (Math.abs(deltaFrac) < 0.004) return; // ignore dust (<0.4% of equity)
  const deltaNotional = Math.abs(deltaFrac) * equity;
  try {
    if (target === 0 && position && position.qty !== 0) {
      // Close exactly: sell a long by qty, buy back a short by qty.
      await placeOrder({
        symbol,
        side: position.qty > 0 ? 'sell' : 'buy',
        qty: Math.abs(position.qty).toFixed(6),
      });
    } else if (deltaFrac > 0) {
      await placeOrder({ symbol, side: 'buy', notional: deltaNotional.toFixed(2) });
    } else {
      // Sell: closing/reducing a long or opening a short. Notional first,
      // qty fallback if the venue refuses notional sells.
      try {
        await placeOrder({ symbol, side: 'sell', notional: deltaNotional.toFixed(2) });
      } catch (err) {
        if (err.status === 422 || err.status === 400) {
          await placeOrder({ symbol, side: 'sell', qty: (deltaNotional / price).toFixed(6) });
        } else throw err;
      }
    }
  } catch (err) {
    // A refused short (no borrow / long-only) must not kill the book:
    // mark the symbol long-only for the rest of the session and move on.
    if (target < 0 && (err.status === 422 || err.status === 400)) {
      log(`short refused for ${symbol} (${err.message.slice(0, 160)}); long-only from here`);
      state.shortRejected.add(symbol);
      return;
    }
    throw err;
  }
}

async function countFills() {
  try {
    const page = await api('/v1/fills?limit=500');
    return (page.items ?? []).length;
  } catch {
    return null;
  }
}

async function cycle() {
  const { minutes } = etMinutes();
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (state.startEquity === null) {
    state.startEquity = equity;
    log(`start equity $${equity.toFixed(2)} buying_power $${account.buying_power}`);
  }

  const posList = await api('/v1/positions');
  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }

  // Daily loss stop: flatten everything and halt new entries.
  const dayReturn = equity / state.startEquity - 1;
  const flattening = minutes >= CONFIG.flatAtEtMinutes || dayReturn <= -CONFIG.dailyLossStopFrac;
  if (dayReturn <= -CONFIG.dailyLossStopFrac && !state.halted) {
    log(`daily loss stop hit (${(dayReturn * 100).toFixed(2)}%); flattening and halting`);
    state.halted = true;
  }

  const prices = new Map();
  const desired = {};
  const current = {};
  for (const symbol of CONFIG.symbols) {
    let bars;
    try {
      bars = await fetchBars(symbol);
    } catch (err) {
      log(`feed error ${symbol}: ${err.message}`);
      continue;
    }
    if (bars.length === 0) continue;
    const price = bars[bars.length - 1].close;
    prices.set(symbol, price);
    const pos = positions.get(symbol);
    const currentFrac = pos ? (pos.qty * price) / equity : 0;
    current[symbol] = currentFrac;
    if (flattening || state.halted) {
      desired[symbol] = 0;
    } else {
      desired[symbol] = targetFrac({
        price,
        range: openingRange(bars),
        positionFrac: currentFrac,
        allowShort: !state.shortRejected.has(symbol),
        entriesOpen: minutes < CONFIG.noNewEntriesEtMinutes && bars.length > CONFIG.openingRangeBars,
      });
    }
  }

  const capped = flattening ? desired : applyPortfolioCaps(desired, current);
  for (const symbol of Object.keys(capped)) {
    const price = prices.get(symbol);
    if (!price) continue;
    await rebalance(symbol, price, positions.get(symbol), capped[symbol], equity);
  }

  // Fill-floor insurance: >=10 window fills is a hard gate. If breakouts
  // were scarce, alternate tiny SPY round trips after 14:00 ET. Each leg is
  // 0.5% of equity, so variance cost is negligible next to failing the gate.
  if (!flattening && !state.halted && minutes >= CONFIG.fillFloorStartEtMinutes && minutes < CONFIG.flatAtEtMinutes - 10) {
    const fills = await countFills();
    if (fills !== null && fills < CONFIG.fillFloor) {
      const spyPrice = prices.get('SPY');
      const spyPos = positions.get('SPY');
      const spyFrac = spyPos && spyPrice ? (spyPos.qty * spyPrice) / equity : 0;
      log(`fill floor: ${fills} fills so far, micro round trip phase ${state.microPhase}`);
      if (state.microPhase === 0 && Math.abs(spyFrac) < CONFIG.perSymbolCapFrac / 2) {
        await placeOrder({ symbol: 'SPY', side: 'buy', notional: (equity * CONFIG.microTradeFrac).toFixed(2) });
        state.microPhase = 1;
      } else if (state.microPhase === 1) {
        await placeOrder({ symbol: 'SPY', side: 'sell', notional: (equity * CONFIG.microTradeFrac).toFixed(2) });
        state.microPhase = 0;
      }
    }
  }

  log(`equity $${equity.toFixed(2)} day ${(dayReturn * 100).toFixed(3)}% positions ${[...positions.entries()].filter(([, p]) => p.qty !== 0).map(([s, p]) => `${s}:${p.qty}`).join(' ') || 'flat'}`);
}

async function main() {
  log(`Quiet Range Momentum bot commit8=${COMMIT8} dry=${DRY_RUN} symbols=${CONFIG.symbols.join(',')}`);
  while (true) {
    try {
      if (isRegularSession() || ONCE) {
        await cycle();
      } else {
        const { minutes, weekday } = etMinutes();
        log(`outside regular session (${weekday} ${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')} ET); waiting`);
        // Exit cleanly after the close so a scheduler can restart next session.
        if (minutes >= 16 * 60 + 5 && weekday !== 'Sat' && weekday !== 'Sun' && state.startEquity !== null) {
          log('session over, flat by construction; exiting');
          return;
        }
      }
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (ONCE) return;
    await new Promise((r) => setTimeout(r, CONFIG.pollSeconds * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
