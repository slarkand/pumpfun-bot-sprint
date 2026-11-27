// Seasoned breakout bot for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea, in one paragraph: most fresh pump.fun curves are noise — a coin that
// has already survived its first minute, gathered a real crowd of distinct
// buyers, and is pressing its recent high with net SOL flowing in is far more
// likely to keep running than a coin that just appeared. So the bot only
// enters mature curves on a buy-pressure breakout, risks a small first stake,
// adds once more only when the move confirms itself, and then lets a stop
// loss, a trailing stop, a take-profit or a hard time limit take it out —
// whole position, no partial exits, no second-guessing.
//
// Determinism: every decision comes from the harness state and this file's
// own tape. No clock, no environment, no Math.random anywhere.

import type {
  Batch,
  BotState,
  ChainEvent,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// All sizes in lamports (bigint) or basis points (integer, 10_000 = 100%).

const LAMPORTS_PER_SOL = 1_000_000_000n;

// Entry window: how many slots one flow window spans (~0.4 s per slot).
const WINDOW_SLOTS = 500;
// A window must have at least this many slots of tape before it can trigger.
const MIN_WINDOW_SLOTS = 60;
// Maturity filter: ignore curves younger than this (~16 s) — the edge is
// catching the ignition, not the late breakout.
const MIN_CURVE_AGE_SLOTS = 40;
// Maturity filter: ignore curves with fewer trades than this.
const MIN_TRADES = 8;
// Maturity filter: the curve must already hold at least this much real SOL.
const MIN_REAL_SOL = 2_000_000_000n;
// Entry signal: buys must be at least this share of window SOL volume.
const MIN_BUY_SHARE_BPS = 7000;
// Entry signal: at least this many distinct buyers in the window.
const MIN_BUYERS = 5;
// Entry signal: price must be up at least this much since the window opened.
const MIN_WINDOW_GAIN_BPS = 100;
// Entry signal: price must sit within this band of the window high.
const NEAR_HIGH_BPS = 9600;
// First stake and the one pyramid add (each capped by the harness size cap).
const FIRST_BUY = 100_000_000n; // 0.10 SOL
const ADD_BUY = 100_000_000n; // 0.10 SOL
const MAX_TRANCHES = 2;
// Do not bother with a buy smaller than this (fees would eat the edge).
const MIN_BUY = 15_000_000n; // 0.015 SOL
// Use at most this share of the harness per-mint size cap, so a fill is not
// clipped by the cap when the reserves move a little between batches.
const CAP_USE_BPS = 9000;
// Pyramid trigger: price at least this far above the entry price.
const ADD_TRIGGER_BPS = 1000;
// Pyramid confirmation: the window must still be buy-dominated.
const ADD_MIN_BUY_SHARE_BPS = 6000;
const ADD_MIN_BUYERS = 4;
// Exits.
const STOP_LOSS_BPS = -500; // -5% from entry: cut losers fast, fees are ~3% a round trip
const TRAIL_ARM_BPS = 600; // trailing stop arms once +6% is reached
const TRAIL_GIVEBACK_BPS = 400; // exit 4 points below the peak gain
const TAKE_PROFIT_BPS = 2000; // +20% — bank the runner before it rolls over
const MAX_HOLD_SLOTS = 1200; // ~8 minutes, then out no matter what
// After a losing exit, do not re-enter the same mint for this long.
const COOLDOWN_SLOTS = 3600;
// Crowd-flip exit: heavy selling while the trade is not yet in profit.
const FLIP_MIN_TRADES = 10;
const FLIP_SELL_MULT = 2; // sell SOL more than 2x buy SOL in the window
const FLIP_MAX_GAIN_BPS = 500;
// At most this many fresh entries per batch (keeps the tape diverse without
// spraying the whole book in one slot).
const MAX_NEW_PER_BATCH = 2;
// Slippage allowances.
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800;

// ------------------------------------------------------------------ tape

/** Per-mint flow tape over the current window, plus lifetime markers. */
interface Tape {
  firstSlot: number;
  winStart: number;
  winOpen: number;
  winHigh: number;
  winLow: number;
  winTrades: number;
  buyLamports: bigint;
  sellLamports: bigint;
  buyCount: number;
  buyers: Set<string>;
  lastPrice: number;
}

/** One open trade, tracked from the decision price (fills land 2 slots later). */
interface OpenTrade {
  entryPrice: number;
  peakGainBps: number;
  tranches: number;
  entrySlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function gainBps(now: number, ref: number): number {
  if (ref <= 0) return 0;
  return Math.floor(((now - ref) / ref) * 10000);
}

// ------------------------------------------------------------------ bot

export class SeasonedBreakout {
  readonly #tapes = new Map<Pubkey, Tape>();
  readonly #trades = new Map<Pubkey, OpenTrade>();
  /** Mints benched after a losing exit, until this slot. */
  readonly #cooldown = new Map<Pubkey, number>();

  /** Fold one batch in and return the orders to send for it. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    const active = this.#noteEvents(batch);
    this.#forgetClosed(state);
    const orders: OrderInput[] = [];
    orders.push(...this.#exits(state));
    orders.push(...this.#pyramids(state));
    orders.push(...this.#entries(state, active));
    return orders;
  }

  // --- tape maintenance -------------------------------------------------

  /** Update tapes from this batch's events; returns mints that traded. */
  #noteEvents(batch: Batch): Pubkey[] {
    const active: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        let tape = this.#tapes.get(e.mint);
        if (tape === undefined) {
          tape = this.#newTape(e.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
          this.#tapes.set(e.mint, tape);
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let tape = this.#tapes.get(e.mint);
      if (tape === undefined) {
        tape = this.#newTape(e.slot, price);
        this.#tapes.set(e.mint, tape);
      }
      if (e.slot - tape.winStart >= WINDOW_SLOTS) this.#rollWindow(tape, e.slot, price);
      tape.winTrades += 1;
      tape.lastPrice = price;
      if (price > tape.winHigh) tape.winHigh = price;
      if (price < tape.winLow) tape.winLow = price;
      const sol = BigInt(e.sol_amount);
      if (e.is_buy) {
        tape.buyLamports += sol;
        tape.buyCount += 1;
        if (tape.buyers.size < 500) tape.buyers.add(e.user);
      } else {
        tape.sellLamports += sol;
      }
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        active.push(e.mint);
      }
    }
    return active;
  }

  #newTape(slot: number, price: number): Tape {
    return {
      firstSlot: slot,
      winStart: slot,
      winOpen: price,
      winHigh: price,
      winLow: price,
      winTrades: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      buyCount: 0,
      buyers: new Set<string>(),
      lastPrice: price,
    };
  }

  #rollWindow(tape: Tape, slot: number, price: number): void {
    tape.winStart = slot;
    tape.winOpen = price;
    tape.winHigh = price;
    tape.winLow = price;
    tape.winTrades = 0;
    tape.buyLamports = 0n;
    tape.sellLamports = 0n;
    tape.buyCount = 0;
    tape.buyers.clear();
  }

  /** Drop bookkeeping for positions the harness already closed. A trade whose
   *  first buy is still in flight (fill lands 2 slots after the decision)
   *  has no position yet — keep its record until the fill arrives. */
  #forgetClosed(state: BotState): void {
    for (const mint of [...this.#trades.keys()]) {
      if (!state.positions.has(mint) && !this.#hasPendingBuy(state, mint)) {
        this.#trades.delete(mint);
      }
    }
  }

  // --- exits ------------------------------------------------------------

  #exits(state: BotState): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      const trade = this.#trades.get(mint);
      if (trade === undefined) continue; // position we did not open; leave it alone
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = this.#markPrice(curve);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      const gain = gainBps(price, trade.entryPrice);
      if (gain > trade.peakGainBps) trade.peakGainBps = gain;
      const tape = this.#tapes.get(mint);
      const crowdFlipped =
        tape !== undefined &&
        tape.winTrades >= FLIP_MIN_TRADES &&
        tape.sellLamports > tape.buyLamports * BigInt(FLIP_SELL_MULT) &&
        gain <= FLIP_MAX_GAIN_BPS;
      const stopHit = gain <= STOP_LOSS_BPS;
      const trailHit = trade.peakGainBps >= TRAIL_ARM_BPS && gain <= trade.peakGainBps - TRAIL_GIVEBACK_BPS;
      const profitHit = gain >= TAKE_PROFIT_BPS;
      const staleHit = state.slot - trade.entrySlot >= MAX_HOLD_SLOTS;
      if (stopHit || trailHit || profitHit || staleHit || crowdFlipped) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        // A losing exit benches the mint: re-entering the same faded coin
        // was the biggest leak in the dev grade (one mint, 17 fills, -0.13 SOL).
        if (gain < 0) this.#cooldown.set(mint, state.slot + COOLDOWN_SLOTS);
        this.#trades.delete(mint);
      }
    }
    return orders;
  }

  /** Latest price for a held mint from its curve reserves. */
  #markPrice(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
    return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  // --- pyramid adds -----------------------------------------------------

  #pyramids(state: BotState): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n) continue;
      const trade = this.#trades.get(mint);
      if (trade === undefined || trade.tranches >= MAX_TRANCHES) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (this.#hasPendingBuy(state, mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      if (gainBps(price, trade.entryPrice) < ADD_TRIGGER_BPS) continue;
      const tape = this.#tapes.get(mint);
      if (tape === undefined) continue;
      if (this.#buyShareBps(tape) < ADD_MIN_BUY_SHARE_BPS) continue;
      if (tape.buyers.size < ADD_MIN_BUYERS) continue;
      const size = this.#sizedBuy(state, mint, ADD_BUY);
      if (size === null) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      trade.tranches += 1;
    }
    return orders;
  }

  // --- fresh entries ----------------------------------------------------

  #entries(state: BotState, active: Pubkey[]): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
    let opened = 0;
    for (const mint of active) {
      if (opened >= MAX_NEW_PER_BATCH) break;
      if (state.committedPositionCount() + opened >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint)) continue;
      if (this.#hasPendingBuy(state, mint)) continue;
      const benchedUntil = this.#cooldown.get(mint);
      if (benchedUntil !== undefined && state.slot < benchedUntil) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const created = curve.created_slot ?? this.#tapes.get(mint)?.firstSlot ?? state.slot;
      if (state.slot - created < MIN_CURVE_AGE_SLOTS) continue;
      if (curve.trades < MIN_TRADES) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      const tape = this.#tapes.get(mint);
      if (tape === undefined) continue;
      if (state.slot - tape.winStart < MIN_WINDOW_SLOTS) continue;
      if (this.#buyShareBps(tape) < MIN_BUY_SHARE_BPS) continue;
      if (tape.buyers.size < MIN_BUYERS) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || tape.winOpen <= 0) continue;
      if (gainBps(price, tape.winOpen) < MIN_WINDOW_GAIN_BPS) continue;
      if (gainBps(price, tape.winHigh) < NEAR_HIGH_BPS - 10000) continue;
      const size = this.#sizedBuy(state, mint, FIRST_BUY);
      if (size === null) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.#trades.set(mint, {
        entryPrice: price,
        peakGainBps: gainBps(price, price),
        tranches: 1,
        entrySlot: state.slot,
      });
      opened += 1;
    }
    return orders;
  }

  // --- helpers ----------------------------------------------------------

  #buyShareBps(tape: Tape): number {
    const total = tape.buyLamports + tape.sellLamports;
    if (total <= 0n) return 0;
    return Number((tape.buyLamports * 10000n) / total);
  }

  #hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  /**
   * Size a buy: the wanted amount, clipped to 90% of the harness per-mint
   * size cap and to free cash (leaving one tx fee spare). Null when the
   * clipped size is too small to be worth the fees.
   */
  #sizedBuy(state: BotState, mint: Pubkey, wanted: bigint): bigint | null {
    const cap = state.maxBuyLamports(mint);
    let size = wanted;
    const capShare = (cap * BigInt(CAP_USE_BPS)) / 10000n;
    if (size > capShare) size = capShare;
    const spare = state.freeCashLamports() - state.txFeeLamports();
    if (size > spare) size = spare;
    if (size < MIN_BUY) return null;
    return size;
  }
}
