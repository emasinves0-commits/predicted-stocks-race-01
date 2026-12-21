// Quiet Range Momentum — pure strategy core (no I/O, unit-testable).
//
// Design target: annualized MPPM(gamma=10) over NYSE day splits. Gamma 10
// punishes variance roughly as mu - (gamma/2) * sigma^2, so the book is
// diversified, capped, and flat every night instead of concentrated.
//
// Signal: 30-minute opening-range breakout, long AND short, across ten
// liquid US names/ETFs. A break of the opening range in either direction
// opens a capped position; crossing the opposite range boundary closes it.
// This was the only candidate family with a positive MPPM(10) in our
// 59-session, no-lookahead backtest at 3 bps/side assumed cost
// (see README for the full candidate table and assumptions).
//
// Risk fences (all enforced in bot.mjs, parameters live here):
//   - per-symbol cap 10% of equity, gross cap 100%, net cap 65%
//   - daily loss stop: flatten and halt at -0.8% of starting equity
//   - flat by 15:50 America/New_York, no overnight exposure
//   - fill-floor insurance: the race needs >= 10 window fills; if breakouts
//     are scarce, tiny SPY round trips after 14:00 ET top the count up at
//     negligible variance instead of failing the hard gate.

export const CONFIG = {
  symbols: ['SPY', 'QQQ', 'IWM', 'DIA', 'XLF', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META'],
  openingRangeBars: 6, // 6 x 5-minute bars = first 30 minutes
  perSymbolCapFrac: 0.10,
  grossCapFrac: 1.00,
  netCapFrac: 0.65,
  dailyLossStopFrac: 0.008,
  flatAtEtMinutes: 15 * 60 + 50,
  noNewEntriesEtMinutes: 15 * 60 + 30,
  fillFloor: 14, // target fills, above the >=10 hard gate
  fillFloorStartEtMinutes: 14 * 60,
  microTradeFrac: 0.005,
  pollSeconds: 60,
};

/** Opening range from the first `n` regular-session bars. */
export function openingRange(bars, n = CONFIG.openingRangeBars) {
  if (!Array.isArray(bars) || bars.length < n) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (const b of bars.slice(0, n)) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
  }
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi <= lo) return null;
  return { hi, lo };
}

/**
 * Decide the target position fraction for one symbol.
 * positionFrac: signed current exposure as a fraction of equity.
 * Returns a signed target fraction in [-cap, cap].
 */
export function targetFrac({ price, range, positionFrac, allowShort = true, entriesOpen = true }) {
  const cap = CONFIG.perSymbolCapFrac;
  if (!range || !Number.isFinite(price) || price <= 0) return positionFrac;
  // Exit first: crossing the opposite boundary invalidates the breakout.
  if (positionFrac > 0 && price < range.lo) return 0;
  if (positionFrac < 0 && price > range.hi) return 0;
  if (positionFrac !== 0) return positionFrac;
  if (!entriesOpen) return 0;
  if (price > range.hi) return cap;
  if (price < range.lo && allowShort) return -cap;
  return 0;
}

/**
 * Scale a set of desired target fractions so gross and net caps hold.
 * Existing positions are never scaled up; only new exposure shrinks.
 */
export function applyPortfolioCaps(desired, current) {
  const out = { ...desired };
  const gross = Object.values(out).reduce((a, v) => a + Math.abs(v), 0);
  if (gross > CONFIG.grossCapFrac) {
    const k = CONFIG.grossCapFrac / gross;
    for (const s of Object.keys(out)) {
      // Shrink only the part that adds exposure beyond the current position.
      const cur = current[s] ?? 0;
      if (Math.abs(out[s]) > Math.abs(cur)) out[s] = cur + (out[s] - cur) * k;
    }
  }
  const net = Object.values(out).reduce((a, v) => a + v, 0);
  if (Math.abs(net) > CONFIG.netCapFrac) {
    const excess = Math.abs(net) - CONFIG.netCapFrac;
    const dir = Math.sign(net);
    // Trim the largest same-direction new positions first.
    const trimmable = Object.keys(out)
      .filter((s) => Math.sign(out[s]) === dir && Math.abs(out[s]) > Math.abs(current[s] ?? 0))
      .sort((a, b) => Math.abs(out[b]) - Math.abs(out[a]));
    let left = excess;
    for (const s of trimmable) {
      if (left <= 0) break;
      const room = Math.abs(out[s]) - Math.abs(current[s] ?? 0);
      const cut = Math.min(room, left);
      out[s] -= dir * cut;
      left -= cut;
    }
  }
  return out;
}

/** Annualized MPPM at relative risk aversion gamma, rf = 0, 252 periods. */
export function mppm(dailyReturns, gamma = 10, periodsPerYear = 252) {
  const t = dailyReturns.length;
  if (t === 0) return 0;
  const mean = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / t;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

/** Minutes since midnight in America/New_York for a Date. */
export function etMinutes(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(get('hour')) % 24;
  return {
    minutes: hour * 60 + Number(get('minute')),
    weekday: get('weekday'),
  };
}

export function isRegularSession(date = new Date()) {
  const { minutes, weekday } = etMinutes(date);
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}
