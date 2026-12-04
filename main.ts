// BTC Ledger bot: slow trend-following entries with a drawdown brake as the only exit.
//
// Strategy (see STRATEGY.md for the full write-up):
//   - Per asset (ETH, SOL, RAY vs BTC) it tracks the closes and compares a
//     16-candle (4h) fast moving average with a 48-candle (12h) slow one.
//     It buys 20% of total holdings when the fast average is above the slow
//     one and the latest close is above the slow average. Once in, it holds:
//     moving-average exits churned on 15-minute noise in backtests (each
//     round trip costs 0.6% in fees and the fill lags a candle), so the
//     trend cross gates entries only and never exits.
//   - The only exit is a global drawdown brake: if estimated total holdings
//     fall more than 2% below their peak, it sells every position and pauses
//     new entries for 12 steps (3h).
//   - No entries in the last 12 steps of the 288-step window.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; volume is "0".
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N} (N 20..100).
//     Any other answer counts as a hold. Read lines until end of input, then exit.
//
// Determinism: no randomness, no time, no network; every comparison is exact
// integer (BigInt) arithmetic, so two runs on the same candles give identical
// decisions. The bot mirrors the ledger's own balances from its decisions and
// the fills it can infer (an order decided on a line fills at the next
// candle's open, so when the asset's next line arrives exactly one step
// later the fill is applied at that line's open; a later line means the
// order was rejected and nothing changed).

const STEP_MS = 15 * 60_000;
const FAST = 16; // candles: 4 hours
const SLOW = 48; // candles: 12 hours
const BUY_PCT = 20; // percent of total holdings per entry
const BRAKE_BPS = 200; // 2% equity drawdown trips the brake
const BRAKE_COOL = 12; // steps new entries stay paused after the brake
const NO_ENTRY_LAST = 12; // no new entries in the last 12 steps
const TOTAL_STEPS = 288; // the window's step count
const START_PBTC = 1000000000000n;
const QTY_PER_UNIT = 1000000000000n;
const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC committed; sell: unused
  qty: bigint; // sell: 10^-12 units to sell; buy: unused
}

interface AssetView {
  closes: bigint[];
  qty: bigint;
  pend: Pending | null;
  cool: number;
  latest: bigint;
}

const views = new Map<string, AssetView>();
for (const a of ['ETH', 'SOL', 'RAY']) {
  views.set(a, { closes: [], qty: 0n, pend: null, cool: 0, latest: 0n });
}

let btc = START_PBTC;
let equityPeak = START_PBTC;
let brakeUntil = -1; // step index; entries resume at this step
let step = -1;
let stepT = -1;

/** Total holdings estimate: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) if (v.qty > 0n) e += value(v.qty, v.latest);
  return e;
}

/** Apply this asset's pending order using this candle's open (it filled at this step's open). */
function applyPending(v: AssetView, t: number, open: bigint): void {
  const pd = v.pend;
  if (pd === null) return;
  if (t === pd.t + STEP_MS) {
    if (pd.side === 'buy') {
      const q = (afterFee(pd.spend) * QTY_PER_UNIT) / open;
      if (q > 0n) {
        btc -= pd.spend;
        v.qty += q;
      }
    } else {
      const gross = value(pd.qty, open);
      btc += afterFee(gross);
      v.qty -= pd.qty;
    }
  }
  // A later line means the order never filled (no candle at the next step): state unchanged.
  v.pend = null;
}

function sumLast(cs: bigint[], w: number): bigint {
  let s = 0n;
  for (let i = cs.length - w; i < cs.length; i++) s += cs[i]!;
  return s;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const v = views.get(asset as string);
  if (v === undefined) return HOLD; // only ETH, SOL, RAY are ever sent
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (tt > stepT) {
    stepT = tt;
    step++;
  }
  applyPending(v, tt, o);
  v.closes.push(k);
  v.latest = k;
  if (v.cool > 0) v.cool--;

  const eq = equity();
  if (eq > equityPeak) equityPeak = eq;

  // Global drawdown brake: equity more than 2% below its peak -> exit everything, pause entries.
  if (eq * 10000n < equityPeak * (10000n - BigInt(BRAKE_BPS))) {
    if (v.qty > 0n && v.pend === null) {
      v.pend = { side: 'sell', t: tt, spend: 0n, qty: v.qty };
      v.cool = BRAKE_COOL;
      return { action: 'sell', pct: 100 };
    }
    if (v.qty === 0n) brakeUntil = Math.max(brakeUntil, step + BRAKE_COOL);
    return HOLD;
  }

  const cs = v.closes;
  const haveWindows = cs.length >= SLOW;
  const fastSum = haveWindows ? sumLast(cs, FAST) : 0n;
  const slowSum = haveWindows ? sumLast(cs, SLOW) : 0n;
  // fast average above slow average: fastSum/FAST > slowSum/SLOW
  const fastAboveSlow = haveWindows && fastSum * BigInt(SLOW) > slowSum * BigInt(FAST);
  const closeAboveSlow = haveWindows && k * BigInt(SLOW) > slowSum;

  // Trend entry: uptrend confirmed, flat, cooled down, brake clear, not at the end of the window.
  if (
    v.qty === 0n &&
    v.pend === null &&
    v.cool === 0 &&
    step >= brakeUntil &&
    step < TOTAL_STEPS - NO_ENTRY_LAST &&
    fastAboveSlow &&
    closeAboveSlow
  ) {
    const waiting = [...views.values()].reduce(
      (s, x) => (x.pend !== null && x.pend.side === 'buy' ? s + x.pend.spend : s),
      0n,
    );
    const spend = (eq * BigInt(BUY_PCT)) / 100n;
    if (spend <= btc - waiting) {
      v.pend = { side: 'buy', t: tt, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
