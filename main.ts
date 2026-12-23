/**
 * Washout buyer: sit in cash, buy a high-beta coin after a sharp two-hour fall, sell the rebound
 * four hours later.
 *
 * It is built for a falling or choppy market, where waiting in cash and catching the rebounds
 * beats holding. The numbers come from eight months of public hourly prices cut into 72-hour
 * windows, not from the contest's dev window. A 4% fall held for 24 hours looked better on the
 * recent months alone, but did nothing on the earlier ones; these held up on both halves.
 */
import { pathToFileURL } from 'node:url';
import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

export const BASKET = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'] as const;
export const LOOKBACK = 2; // hours a fall is measured over
export const WASHOUT = 0.03; // a fall this large buys
export const HOLD = 4; // hours a bought coin is kept
export const LAST_BUY = 69; // hour of the 72-hour window after which a buy could only pay fees
export const MAX_FALL = 20n; // % below the equity peak at which the bot goes to cash for good

const min = (...xs: bigint[]): bigint => xs.reduce((a, b) => (a < b ? a : b));

export class WashoutBuyer {
  /** The first open, then every close: path[i + 1] is the close of hour i. */
  path = new Map<string, number[]>();
  /** Coins bought on a washout, with the hour of the signal. */
  bought = new Map<string, number>();
  hour = -1;
  opened = false;
  peak = 0n;
  stopped = false;

  move(symbol: string): number | null {
    const path = this.path.get(symbol);
    if (!path || path.length <= LOOKBACK) return null;
    return path[path.length - 1] / path[path.length - 1 - LOOKBACK] - 1;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bars = new Map(batch.bars.map((bar) => [bar.symbol, bar]));
    for (const symbol of BASKET) {
      const path = this.path.get(symbol) ?? [];
      const bar = bars.get(symbol);
      if (path.length === 0 && bar) path.push(Number(bar.o));
      const close = state.close(symbol);
      if (path.length > 0 && close !== null) path.push(Number(close)); // a missing hour repeats the last close
      this.path.set(symbol, path);
    }
    if (state.warmingUp) return [];
    this.hour += 1;

    if (state.equity > this.peak) this.peak = state.equity;
    if (state.equity * 100n <= this.peak * (100n - MAX_FALL)) this.stopped = true;

    const floor = BigInt(state.hello.fees.min_notional_quote_units);
    if (!this.opened && BASKET.every((symbol) => bars.has(symbol))) {
      // A quiet window may never wash out: two 0.1% stakes per coin make the minimum of 8 trades.
      this.opened = true;
      const stake = state.equity / 1_000n;
      if (stake < floor) return [];
      return BASKET.flatMap((symbol) =>
        [0, 1].map((): OrderInput => ({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: 1_000 })),
      );
    }

    const goal = (state.equity * BigInt(Math.min(2_500, state.hello.caps.max_weight_bps))) / BPS;
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const symbol of BASKET) {
      const since = this.bought.get(symbol);
      const move = this.move(symbol);
      if (since !== undefined && this.hour - since >= HOLD) this.bought.delete(symbol);
      else if (since === undefined && move !== null && move < -WASHOUT && this.hour <= LAST_BUY) this.bought.set(symbol, this.hour);
      if (!bars.has(symbol)) continue;

      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const value = state.value(symbol, qty);
      const invested = value * 20n > state.equity; // the opening stakes stay far under 5%
      if (this.stopped || !this.bought.has(symbol)) {
        if (invested) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 10_000 });
      } else if (!invested) {
        const amount = min(goal - value, state.weightRoom(symbol), cash);
        if (amount < floor) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: 1_000 });
        cash -= amount;
      }
    }
    return orders;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bot = new WashoutBuyer();
  await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
}
