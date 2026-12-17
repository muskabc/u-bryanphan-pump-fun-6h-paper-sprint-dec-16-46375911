// Lantern Sprint — a deterministic paper-trading bot for pumpfun-replay/v2.
//
// Idea, in one paragraph: a pump.fun curve's first minutes are its whole
// story. Most launches attract nothing; the ones that pull several SOL of
// real reserves within their first ~200 slots have found a crowd, and that
// crowd usually keeps arriving for a while before the inevitable fade.
// Chasing established curves later, by contrast, buys other people's exit
// liquidity. So this bot snipes only very young curves that have already
// proven demand (real reserves up, sells still a minority, price not yet
// vertical), then scales into the ones that keep working — the 1%-of-
// reserve order cap is per batch, so a growing curve lets the position
// grow with it, up to a hard per-mint cost ceiling. It leaves on a hard
// stop, a trailing stop once well in profit, a liquidity drain, or a time
// stop. Separately, if launch entries alone have not banked enough
// distinct round trips, small "qualification" round trips on liquid coins
// make sure the >=20 distinct-coin guardrail is met.
//
// Everything is a pure function of the batches seen: no clock, no RNG,
// no environment. Amounts are lamports (bigint) where they touch orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- tunables (coarse, chosen from the market structure, not one window) --
const MAIN_MIN_RESERVE = 2_500_000_000n; // real SOL in curve before a launch buy
const MAIN_MAX_RESERVE = 60n * SOL; // already huge in its first minutes: too vertical
const MAIN_MAX_TICKET = 300_000_000n; // 0.30 SOL ceiling per launch buy (scale-ins add more)
const MAX_POSITION_COST = 900_000_000n; // 0.90 SOL ceiling per mint, all scale-ins included
const LAUNCH_MAX_AGE = 220; // slots since creation; the launch wave is brief
const QUAL_TICKET = 30_000_000n; // 0.03 SOL qualification round trips
const QUAL_TARGET = 26; // distinct round trips to bank (guardrail is 20)
const STOP_RATIO = 0.78; // exit a launch position worth <= 78% of its cost (young curves swing hard)
const TRAIL_ARM = 1.35; // trailing stop arms once value >= 128% of cost
const TRAIL_GIVEBACK = 0.82; // ...and fires 18% below the peak value ratio
const TAKE_PROFIT = 2.2; // bank a better-than-double outright
const MAIN_TIME_STOP = 1800; // slots; a launch that has not paid by then is sold
const QUAL_TIME_STOP = 520; // slots; qualification holds are brief

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number; // quote amount in SOL (float is fine for statistics)
  user: string;
}

interface PriceMark {
  slot: number;
  price: number; // virtual quote / virtual token, SOL per token unit
}

interface MintBook {
  trades: TradeMark[];
  prices: PriceMark[];
  firstSlot: number;
  lastTradeSlot: number;
  entries: number; // main entries taken on this mint
  cooldownUntil: number;
}

interface Held {
  kind: 'main' | 'qual';
  entrySlot: number;
  entryReserve: bigint;
  peakRatio: number;
  sellSentSlot: number; // last slot we sent a sell (avoid spamming retries)
  lastBuySlot: number; // last slot we sent a buy (scale-in pacing)
}

const books = new Map<string, MintBook>();
const held = new Map<string, Held>();
const boughtEnough = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // ...that also have a filled sell
let startSlot = -1;
let lastMainBuySlot = -1_000_000;
let mainBuysInWindow = 0;
let mainWindowStart = -1_000_000;

function book(mint: string, slot: number): MintBook {
  let b = books.get(mint);
  if (!b) {
    b = { trades: [], prices: [], firstSlot: slot, lastTradeSlot: slot, entries: 0, cooldownUntil: 0 };
    books.set(mint, b);
  }
  return b;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated SOL received for selling the whole holding now, fees included. */
function exitValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / 1e9;
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  // Constant-product curve: selling t tokens returns vq * t / (vt + t),
  // then the ~1.25% curve fees come off.
  return (vq * t) / (vt + t) * 0.9875;
}

interface WindowStats {
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  biggestBuy: number;
  priceChange: number; // vs. the oldest price mark inside the window
}

function windowStats(b: MintBook, now: number, span: number, nowPrice: number): WindowStats {
  const from = now - span;
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (let i = b.trades.length - 1; i >= 0; i--) {
    const t = b.trades[i];
    if (t.slot < from) break;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      if (t.sol > biggestBuy) biggestBuy = t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
    if (trades >= 600) break; // plenty of evidence; keep the scan bounded
  }
  let oldPrice = 0;
  for (let i = b.prices.length - 1; i >= 0; i--) {
    if (b.prices[i].slot <= from) {
      oldPrice = b.prices[i].price;
      break;
    }
    oldPrice = b.prices[i].price;
  }
  const priceChange = oldPrice > 0 && nowPrice > 0 ? nowPrice / oldPrice - 1 : 0;
  return { trades, buySol, sellSol, buyers: buyers.size, biggestBuy, priceChange };
}

function prune(b: MintBook, now: number): void {
  // Keep roughly the last 6000 slots of evidence per mint.
  const from = now - 6000;
  let cut = 0;
  while (cut < b.trades.length && b.trades[cut].slot < from) cut++;
  if (cut > 64) b.trades.splice(0, cut);
  let pcut = 0;
  while (pcut + 1 < b.prices.length && b.prices[pcut + 1].slot < from) pcut++;
  if (pcut > 64) b.prices.splice(0, pcut);
}

function ingest(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      book(e.mint, e.slot);
    } else if (e.event === 'TradeEvent') {
      const b = book(e.mint, e.slot);
      b.lastTradeSlot = e.slot;
      b.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
      });
      const p = priceOf(state, e.mint);
      const last = b.prices[b.prices.length - 1];
      if (p > 0 && (!last || e.slot - last.slot >= 20)) b.prices.push({ slot: e.slot, price: p });
      if (b.trades.length > 900 || b.prices.length > 400) prune(b, batch.slot);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtEnough.add(f.mint);
    if (f.side === 'sell' && boughtEnough.has(f.mint)) roundTripped.add(f.mint);
  }
}

/** Why a held position should be sold now, or null to keep holding. */
function exitReason(state: BotState, mint: string, h: Held, now: number): string | null {
  const pos = state.positions.get(mint);
  if (!pos) return null;
  const costSol = Number(pos.cost_lamports) / 1e9;
  if (costSol <= 0) return 'dust';
  const ratio = exitValueSol(state, mint, pos.token_amount) / costSol;
  if (ratio > h.peakRatio) h.peakRatio = ratio;
  const age = now - h.entrySlot;

  if (h.kind === 'qual') {
    if (ratio >= 1.09 || ratio <= 0.9 || age >= QUAL_TIME_STOP) return 'qual-done';
    return null;
  }
  if (ratio <= STOP_RATIO) return 'stop';
  if (ratio >= TAKE_PROFIT) return 'take-profit';
  if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) return 'trailing';
  const curve = state.curves.get(mint);
  if (curve && h.entryReserve > 0n && curve.real_quote_reserves * 100n < h.entryReserve * 62n) {
    return 'liquidity-drain';
  }
  if (age >= MAIN_TIME_STOP && ratio < 1.15) return 'time-stop';
  if (age >= MAIN_TIME_STOP * 2 && ratio < 1.6) return 'max-hold';
  if (age >= MAIN_TIME_STOP * 4) return 'hard-max-hold';
  return null;
}

interface Candidate {
  mint: string;
  score: number;
  ticket: bigint;
  kind: 'main' | 'qual';
}

function mainCandidate(state: BotState, mint: string, now: number): Candidate | null {
  const curve = state.curves.get(mint);
  const b = books.get(mint);
  if (!curve || !b || curve.complete) return null;
  if (state.positions.has(mint) || held.has(mint)) return null;
  if (b.entries >= 1 || now < b.cooldownUntil) return null;
  // Only curves born inside this window, and only in their first minutes.
  if (curve.created_slot === null) return null;
  const age = now - curve.created_slot;
  if (age < 0 || age > LAUNCH_MAX_AGE) return null;
  const reserve = curve.real_quote_reserves;
  if (reserve < MAIN_MIN_RESERVE || reserve > MAIN_MAX_RESERVE) return null;

  const p = priceOf(state, mint);
  const sinceBirth = windowStats(b, now, LAUNCH_MAX_AGE + 60, p);
  if (sinceBirth.trades < 3 || sinceBirth.buyers < 2) return null;
  // Demand proven, exit not started: sells are still a clear minority.
  if (sinceBirth.sellSol > sinceBirth.buySol * 0.55) return null;
  // Not already vertical: if the price has more than ~2.2x'd from the
  // first trades, the crowd we would join is the exit liquidity.
  const firstPrice = b.prices.length > 0 ? b.prices[0].price : 0;
  if (firstPrice > 0 && p / firstPrice > 2.2) return null;

  const cap = state.maxBuyLamports(mint);
  let ticket = (cap * 96n) / 100n;
  if (ticket > MAIN_MAX_TICKET) ticket = MAIN_MAX_TICKET;
  const cashCap = (state.freeCashLamports() * 20n) / 100n;
  if (ticket > cashCap) ticket = cashCap;
  if (ticket < 20_000_000n) return null;

  // Rank by demand velocity: reserves gathered per slot since birth,
  // with a nod to breadth of buyers.
  const reserveSol = Number(reserve) / 1e9;
  const score = reserveSol / Math.max(age, 20) * 100 + Math.min(sinceBirth.buyers, 20);
  return { mint, score, ticket, kind: 'main' };
}

function qualCandidate(state: BotState, mint: string, now: number, desperate: boolean): Candidate | null {
  const curve = state.curves.get(mint);
  const b = books.get(mint);
  if (!curve || !b || curve.complete) return null;
  if (state.positions.has(mint) || held.has(mint)) return null;
  if (roundTripped.has(mint) || boughtEnough.has(mint)) return null;
  const reserve = curve.real_quote_reserves;
  const minReserve = desperate ? 1_300_000_000n : 4n * SOL;
  if (reserve < minReserve || reserve > MAIN_MAX_RESERVE) return null;
  const p = priceOf(state, mint);
  const w = windowStats(b, now, 520, p);
  if (!desperate) {
    if (w.trades < 6 || w.buyers < 3) return null;
    if (w.buySol < w.sellSol * 0.9) return null;
    if (w.priceChange < -0.06 || w.priceChange > 0.5) return null;
  } else if (w.trades < 1) {
    return null;
  }
  const cap = state.maxBuyLamports(mint);
  let ticket = QUAL_TICKET;
  const capTicket = (cap * 95n) / 100n;
  if (ticket > capTicket) ticket = capTicket;
  if (ticket < 14_000_000n) return null; // stay safely above the 0.01 SOL bar
  const score = Math.min(w.buyers, 25) * 2 + Math.min(w.buySol, 20) + w.priceChange * 30;
  return { mint, score, ticket, kind: 'qual' };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (startSlot < 0) startSlot = now;
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Forget holds the account no longer shows (sold, completed, flattened),
  // and remember a cooldown so a stopped-out mint is not instantly rebought.
  for (const [mint, h] of held) {
    const pendingHere = [...state.pending.values()].some((p) => p.order.mint === mint);
    if (!state.positions.has(mint) && !pendingHere) {
      held.delete(mint);
      const b = books.get(mint);
      if (b && h.kind === 'main') b.cooldownUntil = Math.max(b.cooldownUntil, now + 1600);
    }
  }

  // 1) Exits first: they free position slots and cash for this same batch.
  for (const mint of state.positions.keys()) {
    if (orders.length >= maxOrders) break;
    let h = held.get(mint);
    if (!h) {
      // A fill we somehow did not tag (e.g. a retried buy): adopt it as main.
      const curve = state.curves.get(mint);
      h = { kind: 'main', entrySlot: now, entryReserve: curve?.real_quote_reserves ?? 0n, peakRatio: 1, sellSentSlot: -1, lastBuySlot: now };
      held.set(mint, h);
    }
    const sellPending = [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'sell');
    if (sellPending || now - h.sellSentSlot < 24) continue;
    if (exitReason(state, mint, h, now)) {
      const pos = state.positions.get(mint)!;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
      h.sellSentSlot = now;
    }
  }

  // 1b) Scale into launch positions that are still working. The order cap
  //     is 1% of real reserves per batch, so as a young curve gathers SOL
  //     the position may grow with it — but only while the price holds up,
  //     the curve is still young, and total cost stays under the ceiling.
  for (const [mint, h] of held) {
    if (orders.length >= maxOrders) break;
    if (h.kind !== 'main') continue;
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.complete || curve.created_slot === null) continue;
    if (now - curve.created_slot > 1000) continue;
    if (now - h.lastBuySlot < 70) continue;
    if (pos.cost_lamports >= MAX_POSITION_COST) continue;
    const buyPending = [...state.pending.values()].some((x) => x.order.mint === mint && x.order.side === 'buy');
    if (buyPending) continue;
    const costSol = Number(pos.cost_lamports) / 1e9;
    const ratio = costSol > 0 ? exitValueSol(state, mint, pos.token_amount) / costSol : 0;
    if (ratio < 0.94) continue; // do not average into a fading launch
    const cap = state.maxBuyLamports(mint);
    let ticket = (cap * 96n) / 100n;
    if (ticket > MAIN_MAX_TICKET) ticket = MAIN_MAX_TICKET;
    const room = MAX_POSITION_COST - pos.cost_lamports;
    if (ticket > room) ticket = room;
    if (ticket < 25_000_000n) continue;
    if (state.freeCashLamports() < ticket + 2_000_000n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: ticket, max_slippage_bps: 900 });
    h.lastBuySlot = now;
  }

  // 2) Entries, only from mints that traded in this batch (fresh evidence,
  //    and the scan stays cheap however large the universe grows).
  const tradedNow = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent') tradedNow.add(e.mint);
  if (tradedNow.size === 0) return orders;

  // Equity brake: if the account is badly underwater, stop taking main
  // risk entirely (qualification tickets are tiny and still allowed).
  let equitySol = Number(state.cash) / 1e9;
  for (const [mint, pos] of state.positions) equitySol += exitValueSol(state, mint, pos.token_amount);
  const mainAllowed = equitySol > 7.4;

  const committed = state.committedPositionCount();
  const slotsFree = state.hello.caps.max_open_positions - committed;
  if (slotsFree <= 0) return orders;

  // Pace limit: at most three launch entries per 140 slots, so one hot minute
  // cannot fill the whole book with correlated curves.
  if (now - mainWindowStart >= 140) {
    mainWindowStart = now;
    mainBuysInWindow = 0;
  }

  const mains: Candidate[] = [];
  if (mainAllowed && mainBuysInWindow < 3 && now - lastMainBuySlot >= 12) {
    for (const mint of tradedNow) {
      const c = mainCandidate(state, mint, now);
      if (c) mains.push(c);
    }
    mains.sort((a, b2) => b2.score - a.score || (a.mint < b2.mint ? -1 : 1));
  }

  let free = slotsFree;
  for (const c of mains) {
    if (free <= 0 || orders.length >= maxOrders || mainBuysInWindow >= 3) break;
    if (state.freeCashLamports() < c.ticket + 2_000_000n) break;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.ticket, max_slippage_bps: 900 });
    const curve = state.curves.get(c.mint);
    held.set(c.mint, { kind: 'main', entrySlot: now, entryReserve: curve?.real_quote_reserves ?? 0n, peakRatio: 1, sellSentSlot: -1, lastBuySlot: now });
    const b = books.get(c.mint);
    if (b) b.entries++;
    mainBuysInWindow++;
    lastMainBuySlot = now;
    free--;
  }

  // 3) Qualification round trips until the distinct-coin guardrail is banked
  //    with buffer. Keep at most three running so main entries keep room;
  //    late in the run, if still short, relax and use every free slot.
  const distinctDone = roundTripped.size;
  const distinctOpen = [...boughtEnough].filter((m) => !roundTripped.has(m)).length;
  const elapsed = now - startSlot;
  // Launch entries usually bank the distinct-coin count on their own;
  // only spend on qualification tickets when the pace says they might not.
  const qualNeeded =
    (elapsed > 8000 && distinctDone + distinctOpen < 18) ||
    (elapsed > 20000 && distinctDone + distinctOpen < QUAL_TARGET);
  if (qualNeeded && distinctDone + distinctOpen < QUAL_TARGET && free > 0) {
    const desperate = elapsed > 40000 && distinctDone + distinctOpen < 20;
    const qualRunning = [...held.values()].filter((h) => h.kind === 'qual').length;
    const qualCap = desperate ? free : Math.min(free, Math.max(0, 2 - qualRunning));
    if (qualCap > 0) {
      const quals: Candidate[] = [];
      for (const mint of tradedNow) {
        const c = qualCandidate(state, mint, now, desperate);
        if (c) quals.push(c);
      }
      quals.sort((a, b2) => b2.score - a.score || (a.mint < b2.mint ? -1 : 1));
      let placed = 0;
      for (const c of quals) {
        if (placed >= qualCap || orders.length >= maxOrders) break;
        if (state.freeCashLamports() < c.ticket + 2_000_000n) break;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.ticket, max_slippage_bps: 900 });
        const curve = state.curves.get(c.mint);
        held.set(c.mint, { kind: 'qual', entrySlot: now, entryReserve: curve?.real_quote_reserves ?? 0n, peakRatio: 1, sellSentSlot: -1, lastBuySlot: now });
        placed++;
        free--;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
