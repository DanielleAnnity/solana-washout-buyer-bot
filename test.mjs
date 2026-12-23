// node test.mjs: replays synthetic hourly prices through the strategy and checks its decisions.
import assert from 'node:assert/strict';
import { BASKET, HOLD, LAST_BUY, WashoutBuyer } from './main.ts';

const E9 = 1_000_000_000n;

/** Runs the bot over price paths (USDC per coin) and returns its orders by hour. */
function play(paths, hours, missing = () => false) {
  const bot = new WashoutBuyer();
  const positions = new Map();
  const last = new Map();
  const state = {
    hello: { caps: { max_weight_bps: 2500, max_orders_per_bar: 16 }, fees: { min_notional_quote_units: '1000000' } },
    warmingUp: false,
    positions,
    cash: 10_000_000_000n,
    equity: 10_000_000_000n,
    close: (s) => last.get(s) ?? null,
    value: (s, q) => (q * (last.get(s) ?? 0n)) / E9,
    weightRoom: (s) => {
      const room = state.equity / 4n - state.value(s, positions.get(s)?.qty ?? 0n);
      return room > 0n ? room : 0n;
    },
  };
  const log = [];
  let pending = [];
  for (let hour = 0; hour < hours; hour++) {
    const price = (s) => BigInt(Math.round(paths(s, hour) * 1e9));
    for (const o of pending) {
      const px = price(o.symbol);
      const held = positions.get(o.symbol)?.qty ?? 0n;
      if (o.side === 'sell') {
        state.cash += (o.qty * px) / E9;
        if (held > o.qty) positions.set(o.symbol, { qty: held - o.qty });
        else positions.delete(o.symbol);
      } else {
        state.cash -= o.notional_quote_units;
        positions.set(o.symbol, { qty: held + (o.notional_quote_units * E9) / px });
      }
    }
    assert.ok(state.cash >= 0n, 'never spends more than its cash');
    const bars = BASKET.filter((s) => !missing(s, hour)).map((s) => ({ symbol: s, o: String(price(s)) }));
    for (const b of bars) last.set(b.symbol, price(b.symbol));
    state.equity = state.cash;
    for (const [s, p] of positions) state.equity += state.value(s, p.qty);
    pending = bot.onBatch(state, { seq: hour, fills: [], bars });
    log.push(pending.map((o) => `${o.side} ${o.symbol}`));
  }
  return { log, state };
}

// Flat prices: eight small opening stakes, then cash.
let run = play(() => 1, 72);
assert.equal(run.log[0].length, 8);
assert.equal(run.log.slice(1).flat().length, 0);
assert.ok(run.state.cash > 9_900_000_000n, 'waits in cash');

// WIF falls 5% at hour 12: bought at once, sold HOLD hours later, not bought again on flat prices.
run = play((s, h) => (s === 'WIF' && h >= 12 ? 0.95 : 1), 72);
assert.deepEqual(run.log[12], ['buy WIF']);
assert.deepEqual(run.log[12 + HOLD], ['sell WIF']);
assert.equal(run.log.slice(13 + HOLD).flat().length, 0);

// All four fall together: four buys that share the cash.
run = play((_, h) => (h >= 5 ? 0.96 : 1), 30);
assert.equal(run.log[5].length, 4);

// A fall in the last hours is left alone.
run = play((s, h) => (s === 'RAY' && h > LAST_BUY ? 0.9 : 1), 72);
assert.equal(run.log.slice(LAST_BUY + 1).flat().length, 0);

// A fall in an hour with no bar is acted on when the coin's next bar arrives.
run = play((s, h) => (s === 'POPCAT' && h >= 8 ? 0.9 : 1), 40, (s, h) => s === 'POPCAT' && h === 8);
assert.deepEqual(run.log[8], []);
assert.deepEqual(run.log[9], ['buy POPCAT']);

console.log('ok');
