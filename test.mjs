// Unit checks for the pure strategy core + bind nonce. Run: node test.mjs
import assert from 'node:assert/strict';
import { openingRange, targetFrac, applyPortfolioCaps, mppm, CONFIG } from './strategy.mjs';
import { computeBindNonce } from './bind.mjs';

const bars = Array.from({ length: 6 }, (_, i) => ({ open: 100, high: 101 + i * 0.1, low: 99, close: 100 }));
const range = openingRange(bars);
assert.equal(range.lo, 99);
assert.ok(Math.abs(range.hi - 101.5) < 1e-9);
assert.equal(openingRange(bars.slice(0, 3)), null);

assert.equal(targetFrac({ price: 102, range, positionFrac: 0 }), CONFIG.perSymbolCapFrac);
assert.equal(targetFrac({ price: 98, range, positionFrac: 0 }), -CONFIG.perSymbolCapFrac);
assert.equal(targetFrac({ price: 100, range, positionFrac: 0 }), 0);
assert.equal(targetFrac({ price: 98, range, positionFrac: 0.1 }), 0); // long invalidated
assert.equal(targetFrac({ price: 102, range, positionFrac: -0.1 }), 0); // short invalidated
assert.equal(targetFrac({ price: 102, range, positionFrac: 0, entriesOpen: false }), 0);

const capped = applyPortfolioCaps({ A: 0.1, B: 0.1, C: 0.1, D: 0.1, E: 0.1, F: 0.1, G: 0.1, H: 0.1, I: 0.1, J: 0.1 }, {});
const gross = Object.values(capped).reduce((a, v) => a + Math.abs(v), 0);
const net = Object.values(capped).reduce((a, v) => a + v, 0);
assert.ok(gross <= CONFIG.grossCapFrac + 1e-9, `gross ${gross}`);
assert.ok(net <= CONFIG.netCapFrac + 1e-9, `net ${net}`);

assert.ok(Math.abs(mppm([0, 0])) < 1e-12);
assert.ok(mppm([0.01, 0.01]) > 0);
assert.ok(mppm([0.02, -0.02]) < mppm([0.001, -0.001])); // variance punished

const nonce = computeBindNonce('predicted-stocks-race-01', 'acct', 'agt_x');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, computeBindNonce('predicted-stocks-race-01', 'acct', 'agt_x'));

console.log('all tests passed');
