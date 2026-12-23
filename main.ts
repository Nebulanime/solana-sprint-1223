/**
 * Blended 18h Momentum Gate: Top-4, Cash When Cold
 * =================================================
 *
 * A long-only rotation bot for the agent-fun/bars-replay/v1 protocol
 * (1-hour bars, seven-symbol Solana-ecosystem universe, $10,000 starting
 * capital, 25% maximum weight per symbol, 10 bps fee plus a 5 bps modelled
 * slippage, one-bar execution latency: orders decided on bar k fill at the
 * open of bar k+1, and a sell's proceeds can never fund a buy in the same
 * reply).
 *
 * Strategy
 * --------
 * Every symbol is scored by a blended log-momentum:
 *
 *     score = 0.5 * ln(close_now / close_18_bars_ago)
 *           + 0.5 * ln(close_now / close_9_bars_ago)
 *
 * The 18-bar leg captures the prevailing half-day trend; the 9-bar leg
 * reacts sooner when that trend turns. Averaging the two (rather than
 * trusting either horizon alone) smooths single-bar noise while still
 * exiting names whose momentum has rolled over. Log returns are used so
 * that moves are comparable across symbols with very different price
 * scales, and so that up and down moves of the same proportion score
 * symmetrically.
 *
 * The portfolio is rebalanced every 8 bars, first at
 * seq = max(18, warmupBars) — the earliest bar on which an 18-bar lookback
 * exists and trading is open — and then every 8 bars after that. Eight
 * bars is frequent enough to follow an hourly momentum signal, but sparse
 * enough that fees (10 bps) and slippage do not eat the edge through
 * constant churn.
 *
 * At each rebalance the target portfolio is the top 4 symbols by score,
 * restricted to symbols with a strictly positive score. The positive gate
 * is the defensive half of the strategy: when every symbol is falling,
 * the target is empty and the bot sits in cash instead of holding the
 * "least bad" decliners. Top 4 (rather than top 1 or 2) spreads the book
 * across several independent trends at the 25% weight cap, so one symbol
 * reversing cannot dominate the result.
 *
 * Rotation rules are deliberately minimal-turnover:
 *   - Sell the ENTIRE position of any held symbol that is no longer in
 *     the target.
 *   - Buy target symbols that are not yet held.
 *   - Positions that stay in the target are never resized, even if price
 *     drift has moved them away from 25%. Resizing survivors would pay
 *     fees and slippage to trade against the very trend being ridden.
 *   - If a rebalance sells anything, the buys are deferred to the next
 *     batch. Sell proceeds only become cash after the sell fills at the
 *     next open, so buys decided in the same reply could not be funded by
 *     them anyway; deferring lets the buys be sized against the real,
 *     post-sale cash and equity. If nothing is sold, buys happen on the
 *     rebalance bar itself.
 *
 * Buy sizing: each entrant gets equity * min(25%, 1 / |target|), further
 * capped by the SDK's remaining weight room for that symbol and by an
 * equal share of available cash across the entrants. Because the target
 * holds at most 4 symbols, the 25% cap is what binds in practice: a
 * 2-symbol target invests roughly half the equity and deliberately
 * leaves the rest in cash rather than concentrating into fewer names when
 * fewer trends qualify. Orders below the venue minimum notional are
 * skipped.
 *
 * Every order carries max_slippage_bps = 500. That is wide enough that a
 * normal hourly move between decision close and next open (plus modelled
 * slippage and pool impact) does not cause spurious rejections, while
 * still refusing fills that have run more than 5% away from the price the
 * decision was based on.
 *
 * Minimum-trades guardrail
 * ------------------------
 * The contest requires at least 8 trades. The bot counts every order it
 * sends. At a rebalance on or after seq 58, if fewer than 8 orders have
 * been sent, the positive gate is released for that rebalance (top 4 by
 * score regardless of sign) so the book is populated and rotation can
 * generate trades. If the count is still below 8 after that and a
 * position is held, the bot churns one position — sells it on one batch,
 * buys it back on the next — repeating until 8 orders have been sent. No
 * new churn round-trip is started after seq 68, so the buy-back leg is
 * decided by seq 69 at the latest, inside the 72-bar scored window. The
 * churn is a guardrail of last resort: it only engages late, only when
 * the trade count is short, and it restores the position it sold.
 *
 * Determinism
 * -----------
 * The bot reads no clock, no environment, no randomness and no network.
 * Its only inputs are the hello message and the batches, and all state is
 * derived from them in a fixed order. Ranking ties are broken by universe
 * order (the order symbols appear in the hello), explicitly, so the
 * result does not depend on sort stability. Two runs over the same data
 * therefore produce byte-identical replies.
 */

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

/** Bars of lookback for the slow momentum leg; also the earliest tradable seq. */
const LOOKBACK_SLOW = 18;
/** Bars of lookback for the fast momentum leg. */
const LOOKBACK_FAST = 9;
/** Bars between rebalances. */
const REBALANCE_EVERY = 8;
/** Maximum number of symbols in the target portfolio. */
const TOP_N = 4;
/** Slippage cap sent with every order, in basis points. */
const MAX_SLIPPAGE_BPS = 500;
/** Contest guardrail: at least this many orders must be sent. */
const MIN_ORDERS = 8;
/** From this seq on, a short order count releases the positive gate. */
const GATE_RELEASE_SEQ = 58;
/** A churn round-trip is never started after this seq. */
const CHURN_LAST_START_SEQ = 68;

/** Close history per symbol, keyed by batch seq (warm-up bars included). */
const closeHistory = new Map<string, Map<number, bigint>>();

/** Total orders sent so far, for the minimum-trades guardrail. */
let ordersSent = 0;

/**
 * Buys deferred to the next batch because the rebalance that chose them
 * also sold something (the proceeds must land as cash first). Stores the
 * target symbols and the target size used for sizing.
 */
let pendingBuys: { symbols: string[]; targetSize: number } | null = null;

/**
 * A churn buy-back owed on the next batch: the symbol sold for the
 * minimum-trades guardrail and the approximate notional to restore.
 */
let churnBuyBack: { symbol: string; notional: bigint } | null = null;

/** Seq of the first rebalance; set on hello, when warmupBars is known. */
let firstRebalanceSeq = LOOKBACK_SLOW;

/** Record every bar's close from this batch, warm-up batches included. */
function recordCloses(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    let bySeq = closeHistory.get(bar.symbol);
    if (bySeq === undefined) {
      bySeq = new Map<number, bigint>();
      closeHistory.set(bar.symbol, bySeq);
    }
    bySeq.set(state.seq, BigInt(bar.c));
  }
}

/**
 * Blended log-momentum score for one symbol at the current seq, or null
 * when any of the three closes it needs is missing or non-positive.
 *
 * Conversion safety: closes are u64 values, so Number(close) is at most
 * about 1.8e19 — nowhere near the ~1.8e308 overflow limit of a double.
 * Taking the ratio of the two Numbers before the logarithm keeps the
 * argument near 1 for ordinary moves, and the ~15-16 significant decimal
 * digits a double retains are far more precision than ranking needs.
 * The conversion and Math.log are deterministic within one JS engine, so
 * repeated runs score identically.
 */
function momentumScore(symbol: string, seq: number): number | null {
  const bySeq = closeHistory.get(symbol);
  if (bySeq === undefined) return null;
  const now = bySeq.get(seq);
  const slowThen = bySeq.get(seq - LOOKBACK_SLOW);
  const fastThen = bySeq.get(seq - LOOKBACK_FAST);
  if (now === undefined || slowThen === undefined || fastThen === undefined) return null;
  if (now <= 0n || slowThen <= 0n || fastThen <= 0n) return null;
  const nowNumber = Number(now);
  return (
    0.5 * Math.log(nowNumber / Number(slowThen)) +
    0.5 * Math.log(nowNumber / Number(fastThen))
  );
}

/**
 * The target portfolio for a rebalance: the top TOP_N symbols by score.
 * With the gate on, only strictly positive scores qualify (possibly
 * none, meaning hold cash). Ties break by universe order.
 */
function targetPortfolio(state: BarsState, gateOn: boolean): string[] {
  const scored: { symbol: string; score: number; universeIndex: number }[] = [];
  let universeIndex = 0;
  for (const symbol of state.symbols.keys()) {
    const score = momentumScore(symbol, state.seq);
    if (score !== null && (!gateOn || score > 0)) {
      scored.push({ symbol, score, universeIndex });
    }
    universeIndex += 1;
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.universeIndex - b.universeIndex;
  });
  return scored.slice(0, TOP_N).map((entry) => entry.symbol);
}

/** Symbols currently held with a non-zero quantity, in universe order. */
function heldSymbols(state: BarsState): string[] {
  const held: string[] = [];
  for (const symbol of state.symbols.keys()) {
    const position = state.positions.get(symbol);
    if (position !== undefined && position.qty > 0n) held.push(symbol);
  }
  return held;
}

/** A full-exit sell order for one held symbol. */
function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (position === undefined || position.qty <= 0n) return null;
  return {
    side: 'sell',
    symbol,
    qty: position.qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/** Venue minimum notional for a buy, in quote units. */
function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

/** A buy order for `notional` quote units, with the shared slippage cap. */
function buyOrder(symbol: string, notional: bigint): OrderInput {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/**
 * Buy orders for the entrants of a target portfolio.
 *
 * Each entrant is sized at equity * min(25%, 1 / |target|), capped by the
 * symbol's remaining weight room and by an equal share of the cash across
 * all entrants, and skipped if the result is below the minimum notional.
 * Entrants are bought in target (rank) order.
 */
function buyEntrants(state: BarsState, target: string[], targetSize: number): OrderInput[] {
  const held = new Set(heldSymbols(state));
  const entrants = target.filter((symbol) => !held.has(symbol));
  if (entrants.length === 0 || targetSize <= 0) return [];

  const minimum = minNotional(state);
  // equity * min(1/4, 1/targetSize) == equity / max(4, targetSize).
  const perSymbolTarget = state.equity / BigInt(Math.max(TOP_N, targetSize));
  const cashShare = state.cash / BigInt(entrants.length);

  const orders: OrderInput[] = [];
  for (const symbol of entrants) {
    const notional = cappedAt(cappedAt(perSymbolTarget, state.weightRoom(symbol)), cashShare);
    if (notional < minimum) continue;
    orders.push(buyOrder(symbol, notional));
  }
  return orders;
}

/** The smaller of two bigint amounts: `amount` capped at `cap`. */
function cappedAt(amount: bigint, cap: bigint): bigint {
  return cap < amount ? cap : amount;
}

/** Count the orders being sent, then hand them back as the reply. */
function send(orders: OrderInput[]): OrderInput[] {
  ordersSent += orders.length;
  return orders;
}

function isRebalanceSeq(seq: number): boolean {
  return seq >= firstRebalanceSeq && (seq - firstRebalanceSeq) % REBALANCE_EVERY === 0;
}

await runBars({
  onHello(state) {
    firstRebalanceSeq = Math.max(LOOKBACK_SLOW, state.warmupBars);
  },

  onBatch(state, batch) {
    recordCloses(state, batch.bars);

    // Warm-up bars only build history; orders decided on them are rejected.
    if (state.warmingUp) return [];

    // A churn buy-back is owed from the previous batch: restore the
    // position that was sold for the minimum-trades guardrail, sized to
    // roughly what was sold and capped by cash and weight room.
    if (churnBuyBack !== null) {
      const { symbol, notional } = churnBuyBack;
      churnBuyBack = null;
      if (ordersSent < MIN_ORDERS) {
        const minimum = minNotional(state);
        const amount = cappedAt(cappedAt(notional, state.weightRoom(symbol)), state.cash);
        if (amount >= minimum) {
          return send([buyOrder(symbol, amount)]);
        }
      }
      return [];
    }

    // Buys deferred from a rebalance that sold something: the proceeds
    // have now landed as cash, so size the entrants against real cash.
    if (pendingBuys !== null) {
      const { symbols, targetSize } = pendingBuys;
      pendingBuys = null;
      return send(buyEntrants(state, symbols, targetSize));
    }

    if (isRebalanceSeq(state.seq)) {
      // Late in the window with a short order count, release the positive
      // gate for this rebalance so the book is populated (guardrail).
      const gateOn = !(state.seq >= GATE_RELEASE_SEQ && ordersSent < MIN_ORDERS);
      const target = targetPortfolio(state, gateOn);
      const targetSet = new Set(target);

      const sells: OrderInput[] = [];
      for (const symbol of heldSymbols(state)) {
        if (targetSet.has(symbol)) continue; // Survivor: never resized.
        const order = sellAll(state, symbol);
        if (order !== null) sells.push(order);
      }

      if (sells.length > 0) {
        // Proceeds cannot fund buys in this reply; defer the entrants.
        const held = new Set(heldSymbols(state));
        if (target.some((symbol) => !held.has(symbol))) {
          pendingBuys = { symbols: target, targetSize: target.length };
        }
        return send(sells);
      }
      return send(buyEntrants(state, target, target.length));
    }

    // Minimum-trades guardrail, last resort: still short of orders late
    // in the window and holding a position — churn one position (sell
    // now, buy back next batch). Never start a round-trip after seq 68,
    // and never start one whose buy-back would land on a rebalance bar
    // and crowd it out.
    if (
      state.seq >= GATE_RELEASE_SEQ &&
      state.seq <= CHURN_LAST_START_SEQ &&
      ordersSent < MIN_ORDERS &&
      !isRebalanceSeq(state.seq + 1)
    ) {
      const held = heldSymbols(state);
      const symbol = held[0];
      if (symbol !== undefined) {
        const position = state.positions.get(symbol);
        const order = sellAll(state, symbol);
        if (position !== undefined && order !== null) {
          churnBuyBack = { symbol, notional: state.value(symbol, position.qty) };
          return send([order]);
        }
      }
    }

    return [];
  },
});
