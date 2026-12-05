// BTC Ledger bot (agent-fun/btc-ledger/v1): slow EMA trend-following on ETH, SOL and
// RAY, each quoted in BTC, with a trailing stop. One file, no imports, no network,
// no randomness: the same candles always give the same decisions.
//
// The protocol: one JSON candle line per asset per 15-minute step on stdin
//   {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
// (prices are decimal integer strings in pBTC per whole unit), answered with exactly
// one decision line before the next line is sent:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// N a whole number 20..100. Anything else counts as a hold. Read until EOF, then exit.
//
// Strategy (see STRATEGY.md for the reasoning and the practice-window numbers):
//   - Per asset, log-price EMAs: fast 24 steps (6 h) and slow 96 steps (24 h),
//     seeded at the first close. No trade before 96 closes: the slow EMA must exist.
//   - ENTER when the fast EMA sits at least 0.6% (log) above the slow EMA AND the
//     close is above the close 16 steps ago (4 h momentum confirms the trend).
//     Buy 34% of total holdings, capped by the BTC actually available, so all three
//     assets can be held at once without an insufficient-BTC rejection.
//   - EXIT (sell 100%) when the fast EMA falls back to within the 0.6% gap of the
//     slow EMA, or the close falls 4% below the peak close since entry (trailing stop).
//     After an exit the asset is not re-entered for 24 steps (6 h): a stop or a
//     cross-down that reverses at once is usually noise, and re-entering it
//     immediately pays the 0.3% fee twice for the same whipsaw.
//   - No new buys in the last 8 steps: an order decided there fills at the next open
//     and the final sale would pay a second 0.3% fee for almost no holding time.
//   - The bot mirrors the ledger itself (BTC balance, quantities, pending orders,
//     latest closes, total holdings E) from the candles it has seen, because the
//     replay never tells it its balance. A pending order fills at the open of the
//     asset's next candle; if the next line for that asset is later than one step
//     after the decision, the order was rejected (no candle) and is dropped.
//
// Why this shape: the score is final BTC times (1 - worst drawdown), so a deep
// drawdown costs as much as a lost gain. Fast momentum whipsaws in 15-minute noise
// (the 1-candle momentum baseline scores ~0.62 on the practice window with a 21%
// drawdown); a 24/96 EMA only enters an established trend and exits on a real
// reversal, which keeps drawdowns shallow (~2% on practice) while still catching
// multi-day moves. It was checked on the practice window and on 27 synthetic
// windows (inverted returns, both halves, 24 block-bootstraps): practice score
// 1.0264 BTC, synthetic median 0.991, 10th percentile 0.960, worst 0.945.
//
// Run by the grader as `node main.ts` (Node 22 runs this erasable TypeScript as is).

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FAST_N = 24;
const SLOW_N = 96;
const GAP = 0.006; // log gap fast EMA must hold above slow EMA to enter / stay in
const MOM_N = 16; // entry also needs close above close MOM_N steps ago
const BUY_PCT = 34; // percent of total holdings per asset entry
const TRAIL_NUM = 96n; // exit when close < peak * 96/100 (4% trailing stop)
const TRAIL_DEN = 100n;
const NO_BUY_LAST = 8; // no new buys in the last 8 steps of the 288-step window
const COOLDOWN = 24; // steps to wait before re-entering an asset after selling it
const TOTAL_STEPS = 288;
const HOLD = '{"action":"hold"}';

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity in 1e-12 units. */
  amount: bigint;
  /** The close time (ms) of the candle the order was decided on. */
  t: number;
}

interface AssetState {
  logCloses: number[]; // log of each close seen, oldest first
  emaFast: number; // log-price EMA, seeded at the first close
  emaSlow: number;
  qty: bigint; // units held, in 1e-12 units
  latest: bigint; // latest close, pBTC per unit
  pending: Pending | null;
  peak: bigint; // highest close since entry (0 when flat)
  lastSellStep: number; // step index of the last sell decision (-999: never sold)
}

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let stepIndex = -1; // index of the step of the line being answered
let lastT = -1;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { logCloses: [], emaFast: 0, emaSlow: 0, qty: 0n, latest: 0n, pending: null, peak: 0n, lastSellStep: -999 };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += valueOf(s.qty, s.latest);
  return e;
}

/**
 * Apply (or drop) this asset's pending order against the line just received.
 * It filled at this candle's open when this is the very next step after the
 * decision; when this line is later, the asset had no candle at the next step
 * and the order was rejected. Mirrors ledger.ts's fill rules exactly.
 */
function settlePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * PBTC) / open;
      if (q > 0n) {
        btc -= p.amount;
        s.qty += q;
      }
      // A buy whose quantity floors to 0 is rejected at the fill: no BTC moves.
    } else {
      const gross = valueOf(p.amount, open);
      btc += afterFee(gross);
      s.qty -= p.amount;
    }
  }
  // t > p.t + STEP_MS: rejected (no_candle); t < p.t + STEP_MS cannot happen.
  s.pending = null;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line) as typeof c;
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
  const tN = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  if (openB <= 0n || closeB <= 0n) return HOLD;

  if (tN !== lastT) {
    stepIndex += 1;
    lastT = tN;
  }

  const s = stateFor(asset as string);
  settlePending(s, tN, openB);
  s.latest = closeB;

  const logClose = Math.log(Number(closeB));
  const closes = s.logCloses;
  closes.push(logClose);
  const aF = 2 / (FAST_N + 1);
  const aS = 2 / (SLOW_N + 1);
  s.emaFast = closes.length === 1 ? logClose : aF * logClose + (1 - aF) * s.emaFast;
  s.emaSlow = closes.length === 1 ? logClose : aS * logClose + (1 - aS) * s.emaSlow;
  if (s.qty > 0n && closeB > s.peak) s.peak = closeB;

  if (closes.length < SLOW_N) return HOLD;

  const up = s.emaFast > s.emaSlow + GAP;
  const held = s.qty > 0n;
  const pendingBuy = s.pending !== null && s.pending.side === 'buy';
  const pendingSell = s.pending !== null && s.pending.side === 'sell';

  if (!held && !pendingBuy) {
    const momentumOk = closes.length > MOM_N && logClose > closes[closes.length - 1 - MOM_N]!;
    const cooledDown = stepIndex - s.lastSellStep >= COOLDOWN;
    if (up && momentumOk && cooledDown && stepIndex < TOTAL_STEPS - NO_BUY_LAST) {
      const e = equity();
      const reserved = [...assets.values()].reduce(
        (sum, a) => (a.pending !== null && a.pending.side === 'buy' ? sum + a.pending.amount : sum),
        0n,
      );
      const cash = btc - reserved;
      if (cash > 0n) {
        let pct = Number((cash * 100n) / e);
        if (pct > BUY_PCT) pct = BUY_PCT;
        if (pct >= 20) {
          const spend = (e * BigInt(pct)) / 100n;
          s.pending = { side: 'buy', amount: spend, t: tN };
          s.peak = closeB;
          return `{"action":"buy","pct":${pct}}`;
        }
      }
    }
    return HOLD;
  }

  if (held && !pendingSell) {
    const trailed = s.peak > 0n && closeB * TRAIL_DEN < s.peak * TRAIL_NUM;
    if (!up || trailed) {
      const e = equity();
      const want = e; // sell 100% of holdings: the whole position
      let q = (want * PBTC) / closeB;
      if (q > s.qty) q = s.qty;
      if (q > 0n) {
        s.pending = { side: 'sell', amount: q, t: tN };
        s.lastSellStep = stepIndex;
        return '{"action":"sell","pct":100}';
      }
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
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
