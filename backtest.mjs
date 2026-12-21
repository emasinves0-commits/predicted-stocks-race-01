// Deterministic intraday backtest (Node 22+, stdlib only).
//
// Data: Yahoo Finance public chart endpoint, 5-minute regular-session bars,
// trailing 60 days, fetched live when this script runs (results therefore
// move with the sample; the README records the sample we measured).
// Method: signal on bar t close, fill at bar t+1 open (no lookahead),
// flat every day, cost assumption 3 bps per side (1 bp fee + 2 bp slippage;
// the venue's exact fee schedule is not published in its OpenAPI contract).
// Score: annualized MPPM(gamma=10) over daily splits, rf = 0, 252/year.

import { CONFIG, openingRange, mppm } from './strategy.mjs';

const COST = 0.0003;

async function fetchDays(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=60d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc.chart.result[0];
  const q = result.indicators.quote[0];
  const days = new Map();
  result.timestamp.forEach((t, i) => {
    if (q.close[i] == null) return;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(t * 1000));
    if (!days.has(day)) days.set(day, []);
    days.get(day).push({ open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] ?? 0 });
  });
  for (const [day, bars] of days) if (bars.length < 60) days.delete(day);
  return days;
}

function runOrb(data, days, symbols, cap, allowShort) {
  const daily = [];
  let fills = 0;
  for (const day of days) {
    let ret = 0;
    for (const symbol of symbols) {
      const bars = data.get(symbol).get(day);
      const range = openingRange(bars);
      let pos = 0;
      for (let i = 0; i < bars.length - 1; i++) {
        const price = bars[i].close;
        let target = pos;
        if (pos > 0 && price < range.lo) target = 0;
        else if (pos < 0 && price > range.hi) target = 0;
        else if (pos === 0 && i >= CONFIG.openingRangeBars && price > range.hi) target = cap;
        else if (pos === 0 && i >= CONFIG.openingRangeBars && price < range.lo && allowShort) target = -cap;
        if (i * 5 >= 375) target = 0;
        if (target !== pos) {
          ret -= Math.abs(target - pos) * COST;
          fills += 1;
          pos = target;
        }
        const segEnd = i + 2 < bars.length ? bars[i + 2].open : bars[i + 1].close;
        ret += pos * (segEnd / bars[i + 1].open - 1);
      }
    }
    daily.push(ret);
  }
  return { daily, fills };
}

function report(name, { daily, fills }) {
  const mu = daily.reduce((a, r) => a + r, 0) / daily.length;
  const vol = Math.sqrt(daily.reduce((a, r) => a + (r - mu) ** 2, 0) / daily.length);
  console.log(
    `${name.padEnd(34)} MPPM10=${mppm(daily).toFixed(3)} mean/day=${(mu * 100).toFixed(3)}% ` +
    `vol/day=${(vol * 100).toFixed(3)}% worst=${(Math.min(...daily) * 100).toFixed(2)}% fills/day=${(fills / daily.length).toFixed(1)}`,
  );
}

const data = new Map();
for (const symbol of CONFIG.symbols) data.set(symbol, await fetchDays(symbol));
const days = [...data.get(CONFIG.symbols[0]).keys()]
  .filter((d) => CONFIG.symbols.every((s) => data.get(s).has(d)))
  .sort();
console.log(`sessions=${days.length} ${days[0]}..${days[days.length - 1]} cost=3bp/side`);
report('orb long/short 10sym cap10%', runOrb(data, days, CONFIG.symbols, 0.10, true));
report('orb long/short 10sym cap5%', runOrb(data, days, CONFIG.symbols, 0.05, true));
report('orb long-only 10sym cap5%', runOrb(data, days, CONFIG.symbols, 0.05, false));
report('orb long/short SPY/QQQ cap10%', runOrb(data, days, ['SPY', 'QQQ'], 0.10, true));
