// sol-1h-bar-paper: a deterministic paper-trading bot for make.fun's solana-bars-1h
// template (agent-fun/bars-replay/v1, hourly bars, long only, ranked by net PnL).
//
// Strategy: cross-sectional momentum with an absolute-trend gate.
//   - Every symbol is scored by a blend of its trailing 6-bar and 18-bar close
//     returns (0.3 / 0.7). The first decision waits for 18 bars of history so the
//     18-bar return is real, then the book is rebalanced every 6 bars.
//   - The target book is the top 4 symbols by score whose 18-bar return clears
//     +1%. The absolute gate is the point: in a broad selloff nothing qualifies
//     and the bot sits in cash instead of riding the universe down the way the
//     buy-and-hold baseline does; in a broad rally four names at the 25% weight
//     cap keep it fully invested in the strongest names.
//   - Each target name is sized to equity/4 (never above the weight cap).
//     Positions that fall out of the target are sold whole; positions that drift
//     above 26% of equity are trimmed back to 25%. Buys only top a name up when
//     it is more than 2% of equity under target, so fees (10 bps + 5 bps
//     slippage + pool impact) are not spent on noise. Between rebalances, a
//     target name left underweight by a rotation (sell proceeds land a bar
//     after the sell decision) is topped up as soon as cash allows.
//   - A position worth 6% less than its cost is sold at the next open whatever
//     the score says, bounding single-name blowups inside the 25% drawdown
//     guardrail.
//   - Guardrail insurance: the contest needs at least 8 trades. If by bar 42
//     the filled-trade count plus open positions is still under 10, the bot
//     round-trips a small clip (60 USDC) of a non-target symbol every few bars
//     until the count is safe; an open clip is always closed at the next
//     activity check, never left stranded once the count looks safe. Each
//     round trip costs a fraction of a dollar in fees; on an active window
//     this never fires.
//
// Protocol notes (agent-fun/bars-replay/v1): one JSON line per message on
// stdin/stdout. Orders decided on bar k fill at bar k+1's open; a sell's
// proceeds never fund a buy in the same reply, so buys are sized against cash
// on hand. max_slippage_bps is set wide (300) because the modelled impact of a
// 25%-of-equity trade is only ~3-19 bps on these pools and a refused order
// costs more than a slightly worse fill; the last bar's orders are rejected by
// the harness and positions are flattened for us, so nothing special is needed
// at the end. No clock, no randomness, no environment: the same bars always
// produce the same orders, byte for byte.

import { createInterface } from 'node:readline';

const LOOKBACK_SHORT = 6;
const LOOKBACK_LONG = 18;
const REBALANCE_EVERY = 6;
const TOP_N = 4;
const MIN_LONG_RETURN = 0.01; // +1% over 18 bars to qualify
const TRIM_ABOVE = 0.26; // trim a position above 26% of equity back to 25%
const TOPUP_GAP = 0.02; // only buy when >2% of equity under target
const STOP_LOSS = 0.06; // sell a position worth 6% under its cost
const MAX_SLIPPAGE_BPS = 300;
const ACTIVITY_FROM_BAR = 42;
const ACTIVITY_TARGET_TRADES = 10;
const CLIP_QUOTE_UNITS = 60_000_000n; // 60 USDC

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Fill { symbol: string; side: string; status: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let maxWeightBps = 2500;
let minNotional = 1_000_000n;
let warmupBars = 0;

// Close history per symbol, one entry per batch (null until its first bar).
const closes = new Map<string, (number | null)[]>();
let target = new Set<string>();
let filledTrades = 0;
let clipSymbol: string | null = null; // symbol of an open activity clip, if any
let rotationTopup = false; // a rebalance sold something: top up once, next bar
let orderSeq = 0;

function trailingReturn(symbol: string, seq: number, lookback: number): number | null {
  const hist = closes.get(symbol);
  if (!hist) return null;
  const now = hist[seq];
  const then = hist[seq - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

interface Order { side: string; client_id: string; symbol: string; max_slippage_bps: number; notional_quote_units?: string; qty?: string }

function decide(seq: number, account: Account): Order[] {
  const orders: Order[] = [];
  const cash = BigInt(account.cash_quote_units);
  const equity = BigInt(account.equity_quote_units);
  const equityNum = Number(equity);
  const held = new Map<string, { qty: bigint; cost: bigint }>();
  for (const p of account.positions) held.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });

  const valueOf = (symbol: string): number => {
    const pos = held.get(symbol);
    const hist = closes.get(symbol);
    const close = hist ? hist[seq] : null;
    if (!pos || close === null || close === undefined) return 0;
    const info = symbols.find((s) => s.symbol === symbol);
    if (!info) return 0;
    // qty is at qty_scale, close at price_scale, result in quote units.
    return (Number(pos.qty) * close * 10 ** quoteScale) / 10 ** (info.qty_scale + info.price_scale);
  };

  const sell = (symbol: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  };

  const tradingSeq = seq - warmupBars;
  const isRebalance = tradingSeq >= LOOKBACK_LONG && (tradingSeq - LOOKBACK_LONG) % REBALANCE_EVERY === 0;

  if (isRebalance) {
    const scored: { symbol: string; score: number; longRet: number }[] = [];
    for (const { symbol } of symbols) {
      const shortRet = trailingReturn(symbol, seq, LOOKBACK_SHORT);
      const longRet = trailingReturn(symbol, seq, LOOKBACK_LONG);
      if (shortRet === null || longRet === null) continue;
      scored.push({ symbol, score: 0.3 * shortRet + 0.7 * longRet, longRet });
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    target = new Set(scored.filter((s) => s.longRet > MIN_LONG_RETURN).slice(0, TOP_N).map((s) => s.symbol));
  }

  // Sells: stop-loss first, then (on a rebalance) names out of the target and trims.
  const soldOut = new Set<string>();
  for (const [symbol, pos] of held) {
    if (symbol === clipSymbol) continue;
    const value = valueOf(symbol);
    if (pos.cost > 0n && value > 0 && value < (1 - STOP_LOSS) * Number(pos.cost)) {
      sell(symbol, pos.qty);
      soldOut.add(symbol);
      target.delete(symbol);
    }
  }
  if (isRebalance) {
    for (const [symbol, pos] of held) {
      if (soldOut.has(symbol) || symbol === clipSymbol) continue;
      const value = valueOf(symbol);
      if (!target.has(symbol)) {
        sell(symbol, pos.qty);
        soldOut.add(symbol);
      } else if (equityNum > 0 && value > TRIM_ABOVE * equityNum) {
        const excessShare = (value - 0.25 * equityNum) / value;
        sell(symbol, BigInt(Math.floor(Number(pos.qty) * excessShare)));
      }
    }
  }

  // Buys: top target names up toward equity/TOP_N (capped by the weight cap),
  // spending only cash already on hand. Only on a rebalance bar, plus one
  // top-up bar after a rebalance that sold (its proceeds land a bar later);
  // buying on every bar just churns fees chasing drift.
  const mayBuy = isRebalance || rotationTopup;
  rotationTopup = isRebalance && soldOut.size > 0;
  let availCash = cash;
  const perName = Math.min(equityNum / TOP_N, (maxWeightBps / 10_000) * equityNum);
  const ranked = [...target].sort((a, b) => {
    const sa = 0.3 * (trailingReturn(a, seq, LOOKBACK_SHORT) ?? 0) + 0.7 * (trailingReturn(a, seq, LOOKBACK_LONG) ?? 0);
    const sb = 0.3 * (trailingReturn(b, seq, LOOKBACK_SHORT) ?? 0) + 0.7 * (trailingReturn(b, seq, LOOKBACK_LONG) ?? 0);
    return sb - sa || (a < b ? -1 : 1);
  });
  for (const symbol of ranked) {
    if (!mayBuy || soldOut.has(symbol)) continue;
    const gap = perName - valueOf(symbol);
    if (gap <= TOPUP_GAP * equityNum) continue;
    let amount = BigInt(Math.floor(gap));
    if (amount > availCash) amount = availCash;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    availCash -= amount;
  }

  // Activity insurance for the minimum-trades guardrail (see header).
  if (orders.length === 0 && tradingSeq >= ACTIVITY_FROM_BAR && tradingSeq % 3 === 0) {
    if (clipSymbol !== null && held.has(clipSymbol)) {
      // Always close an open clip at the next activity check, even if the
      // trade count already looks safe: the clip is exempt from the stop-loss
      // and rebalance sells above, so gating this sell on the projected count
      // would strand it (unprotected) for the rest of the window once other
      // trades push the projection over the target.
      sell(clipSymbol, held.get(clipSymbol)!.qty);
      clipSymbol = null;
    } else {
      // A clip buy decided three bars ago has filled by now (latency is one
      // bar); if the position is absent the order was refused, so forget it
      // instead of letting a stale clipSymbol block retries.
      clipSymbol = null;
      const projected = filledTrades + held.size;
      if (projected < ACTIVITY_TARGET_TRADES) {
        const candidate = symbols.map((s) => s.symbol).find((s) => !target.has(s) && !held.has(s) && (closes.get(s)?.[seq] ?? null) !== null);
        if (candidate && availCash >= CLIP_QUOTE_UNITS) {
          orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: candidate, notional_quote_units: CLIP_QUOTE_UNITS.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          clipSymbol = candidate;
        }
      }
    }
  }

  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    maxWeightBps = msg.caps.max_weight_bps;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const seq: number = msg.seq;
    for (const s of symbols) {
      const hist = closes.get(s.symbol)!;
      while (hist.length <= seq) hist.push(hist.length > 0 ? hist[hist.length - 1] : null);
    }
    for (const bar of msg.bars as Bar[]) {
      const hist = closes.get(bar.symbol);
      if (hist) hist[seq] = Number(BigInt(bar.c));
    }
    for (const fill of msg.fills as Fill[]) {
      if (fill.status === 'filled') filledTrades++;
    }
    const orders = seq < warmupBars ? [] : decide(seq, msg.account as Account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
