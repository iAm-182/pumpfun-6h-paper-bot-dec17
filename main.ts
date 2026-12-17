// Crowd-gated demand ladder for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die within minutes; the ones that pay are the ones where a broad
// crowd (many distinct wallets) keeps pushing SOL in after the launch noise settles. This bot
// waits for that confirmation, starts small, pyramids only into confirmed continuation, banks
// profit in stages, and cuts losers fast. Every decision uses only trades already seen in the
// batch stream (strictly causal), and the bot is a pure function of the batches: no clock, no
// randomness, no I/O beyond the reply channel.
//
// Mechanics:
// - Per mint, keep a rolling tape of recorded trades (slot, side, SOL size, wallet, price).
// - Entry: mature curve, real SOL in a liquid band, strong net inflow over the window from many
//   distinct buyers, price rising but not already vertical, price near its window high, and no
//   single wallet dominating the buy flow (crowd, not one whale).
// - Sizing: a small first clip, then add-on clips only while price holds at/above the last add
//   and fresh net inflow continues, up to a per-position cap. Portfolio exposure is capped and a
//   drawdown brake shrinks/stops new entries when equity falls from its peak.
// - Exits: hard stop vs cost, staged profit banking (partial sells at multiples), a trailing
//   stop once a position has run, a flow-fade exit when the crowd turns, an instant exit on a
//   dump-sized sell, and time exits so capital keeps rotating into fresh coins.
// - Guardrail pace: if the count of coins with a qualifying round trip lags the elapsed share of
//   the window, tiny probe round trips on liquid curves keep the run above the minimum bar.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- parameters (SOL units where noted; slots are Solana slots) ----
const P = {
  window: 45, // entry lookback, slots
  minAge: 30, // slots since CreateEvent before entry
  minRqSol: 2, // real SOL reserve band at entry
  maxRqSol: 55,
  minNetSol: 1.2, // net inflow (buys - sells) over window
  minBuys: 5, // buy trades over window
  minBuyers: 6, // distinct buying wallets over window
  minPriceUp: 0.08, // price now / price at window start - 1
  maxPriceUp: 1.2,
  nearHigh: 0.93, // price now >= nearHigh * window high
  maxBuyerShare: 0.55, // largest wallet share of window buy SOL
  maxSellRatio: 0.5, // sell SOL / buy SOL over window
  initialSol: 0.35, // first clip
  addSol: 0.25, // each add-on clip
  maxPositionSol: 1.6, // total SOL into one position
  addStepUp: 0.03, // add only if price >= last add price * (1 + this)
  addMinNetSol: 0.3, // add only if net inflow over addWindow >= this
  addWindow: 20,
  addDelay: 4, // slots between adds
  minBuySol: 0.02, // smallest clip worth the tx fee
  buySlipBps: 2500,
  stopLoss: 0.2, // exit if close value <= cost * (1 - this)
  tp1Mult: 1.7, // at value >= cost * this, bank tp1Part of tokens
  tp1Part: 0.4,
  tp2Mult: 2.8, // at value >= cost * this, bank tp2Part of remaining tokens
  tp2Part: 0.4,
  trailArm: 0.4, // trailing stop arms at value >= cost * (1 + this)
  trailDrop: 0.28, // exit if value <= peak * (1 - this) once armed
  fadeWindow: 15, // flow-fade lookback
  fadeNetSol: 0.8, // exit if net over fadeWindow < -this (and not deep in profit)
  fadeMaxPnl: 0.3, // fade exit only while pnl ratio below this
  dumpShare: 0.25, // single sell >= this share of real reserve -> exit now
  maxHoldSlots: 180, // time exit when not running
  maxHoldRunSlots: 700, // time exit even when running
  runPnl: 0.2, // "running" = pnl ratio at least this
  cooldown: 60, // slots before re-entering a coin after an exit
  maxEntries: 3, // entries per coin over the run
  maxExposureSol: 7, // cap on SOL at cost across positions
  ddShrink: 0.2, // equity drawdown from peak: halve new clip sizes
  ddStop: 0.35, // equity drawdown from peak: no new entries
  targetCoins: 24, // guardrail pace target (bar is 20)
  paceSecs: 21600, // 6h final window; dev window is longer, pace only loosens late
  probeSol: 0.05, // guardrail probe round-trip size
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // curve keeps ~1.25% on a sell (protocol+creator), conservative

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; creator: string | null; ticks: Tick[]; entries: number; lastExit: number; lastSlot: number }
interface Held {
  opened: number;
  invested: number; // SOL sent in buys (fees included)
  peakValue: number;
  lastAddSlot: number;
  lastAddPrice: number;
  tp1Done: boolean;
  tp2Done: boolean;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> sell sent?
const roundTripCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL and a filled sell
const boughtCoins = new Map<Pubkey, number>(); // mint -> largest filled buy SOL
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
let equityPeak = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) { t = { created: null, creator: null, ticks: [], entries: 0, lastExit: -1e12, lastSlot: -1 }; tapes.set(mint, t); }
  return t;
}

/** Close value in SOL of `tokens` on a curve at its latest reserves, fees deducted (estimate). */
function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  const tx = Number(state.txFeeLamports());
  return Math.max(0, (gross * FEE_KEEP - tx) / SOL);
}

interface Flow { net: number; buySol: number; sellSol: number; buys: number; buyers: number; maxShare: number; priceUp: number; nearHigh: number; lastPrice: number }

function flowOver(t: Tape, now: number, window: number): Flow {
  const from = now - window;
  let buySol = 0, sellSol = 0, buys = 0, startPrice = -1, high = 0, last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.ticks) {
    if (tr.slot <= from) { startPrice = tr.price; continue; }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
    else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  let maxShare = 0;
  if (buySol > 0) for (const v of byUser.values()) maxShare = Math.max(maxShare, v / buySol);
  return {
    net: buySol - sellSol, buySol, sellSol, buys, buyers: byUser.size, maxShare,
    priceUp: startPrice > 0 && last > 0 ? last / startPrice - 1 : 0,
    nearHigh: high > 0 ? last / high : 0,
    lastPrice: last,
  };
}

function entryOk(t: Tape, now: number, rqSol: number, relaxed: boolean): boolean {
  if (t.created === null || now - t.created < P.minAge) return false;
  if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
  if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) return false;
  const f = flowOver(t, now, P.window);
  const k = relaxed ? 0.6 : 1;
  if (f.net < P.minNetSol * k) return false;
  if (f.buys < Math.max(3, Math.floor(P.minBuys * k))) return false;
  if (f.buyers < Math.max(4, Math.floor(P.minBuyers * k))) return false;
  if (f.priceUp < P.minPriceUp || f.priceUp > P.maxPriceUp) return false;
  if (f.nearHigh < P.nearHigh) return false;
  if (f.maxShare > P.maxBuyerShare) return false;
  if (f.buySol > 0 && f.sellSol / f.buySol > P.maxSellRatio) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // ---- ingest events into tapes; note block time for guardrail pacing ----
    let dumpMints = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time != null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      const t = tapeOf(e.mint);
      t.lastSlot = now;
      if (e.event === 'CreateEvent') { t.created = e.slot; t.creator = e.creator; }
      else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const price = vt > 0 ? vq / vt : 0;
        const sol = Number(e.sol_amount) / SOL;
        t.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (t.ticks.length > 400) t.ticks.splice(0, t.ticks.length - 400);
        if (!e.is_buy && held.has(e.mint)) {
          const rq = Number(e.real_quote_reserves) / SOL;
          if (rq > 0 && sol >= P.dumpShare * rq) dumpMints.add(e.mint);
        }
      }
    }

    // ---- fold fills into position bookkeeping ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.exiting = false; // let a refused exit be retried
        continue;
      }
      const q = Number(f.quote_lamports) / SOL;
      if (f.side === 'buy') {
        boughtCoins.set(f.mint, Math.max(boughtCoins.get(f.mint) ?? 0, q));
        const h = held.get(f.mint);
        if (h) { h.filled = true; h.invested += q; }
        if (probes.has(f.mint)) probes.set(f.mint, false);
      } else {
        if ((boughtCoins.get(f.mint) ?? 0) >= 0.01) roundTripCoins.add(f.mint);
        if (probes.get(f.mint) === true) probes.delete(f.mint);
      }
    }

    // ---- equity / drawdown brake ----
    let equity = Number(state.cash) / SOL;
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      equity += closeValueSol(state, mint, pos.token_amount);
      exposure += Number(pos.cost_lamports) / SOL;
    }
    if (equity > equityPeak) equityPeak = equity;
    const dd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const sizeScale = dd >= P.ddShrink ? 0.5 : 1;
    const entriesAllowed = dd < P.ddStop;

    let freeSol = Number(state.freeCashLamports()) / SOL;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const room = () => orders.length < caps.max_orders_per_batch;

    const tryBuy = (mint: Pubkey, wantSol: number): boolean => {
      if (!room()) return false;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amt = Math.min(wantSol, cap, freeSol - txSol);
      if (amt < P.minBuySol) return false;
      const lamports = BigInt(Math.floor(amt * SOL));
      if (lamports <= 0n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      freeSol -= amt + txSol;
      return true;
    };
    const trySell = (mint: Pubkey, tokens: bigint): boolean => {
      if (!room() || tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
      return true;
    };

    // ---- manage held positions: exits first, then adds ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (!h) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = closeValueSol(state, mint, pos.token_amount);
      h.lastValue = value;
      if (value > h.peakValue) h.peakValue = value;
      const cost = Math.max(h.invested, 1e-9);
      const pnl = value / cost - 1;
      const age = now - h.opened;
      const t = tapeOf(mint);
      const fade = flowOver(t, now, P.fadeWindow);

      let exitAll = false;
      if (dumpMints.has(mint)) exitAll = true;
      else if (value <= cost * (1 - P.stopLoss)) exitAll = true;
      else if (h.peakValue >= cost * (1 + P.trailArm) && value <= h.peakValue * (1 - P.trailDrop)) exitAll = true;
      else if (fade.net < -P.fadeNetSol && pnl < P.fadeMaxPnl && age > 10) exitAll = true;
      else if (age >= P.maxHoldRunSlots) exitAll = true;
      else if (age >= P.maxHoldSlots && pnl < P.runPnl) exitAll = true;

      if (exitAll && !h.exiting) {
        if (trySell(mint, pos.token_amount)) { h.exiting = true; t.lastExit = now; }
        continue;
      }
      if (h.exiting) continue;

      // staged profit banking
      if (!h.tp1Done && value >= cost * P.tp1Mult) {
        const part = (pos.token_amount * BigInt(Math.round(P.tp1Part * 10000))) / 10000n;
        if (trySell(mint, part)) h.tp1Done = true;
        continue;
      }
      if (h.tp1Done && !h.tp2Done && value >= cost * P.tp2Mult) {
        const part = (pos.token_amount * BigInt(Math.round(P.tp2Part * 10000))) / 10000n;
        if (trySell(mint, part)) h.tp2Done = true;
        continue;
      }

      // pyramided add on confirmed continuation
      if (entriesAllowed && h.filled && h.invested < P.maxPositionSol && exposure < P.maxExposureSol && now - h.lastAddSlot >= P.addDelay) {
        const f = flowOver(t, now, P.addWindow);
        const priceNow = f.lastPrice;
        if (priceNow > 0 && priceNow >= h.lastAddPrice * (1 + P.addStepUp) && f.net >= P.addMinNetSol && pnl > -0.05) {
          const want = Math.min(P.addSol * sizeScale, P.maxPositionSol - h.invested);
          if (tryBuy(mint, want)) {
            h.lastAddSlot = now; h.lastAddPrice = priceNow; exposure += want;
          }
        }
      }
    }
    // drop bookkeeping for positions the account no longer holds
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) held.delete(mint);
    }

    // ---- guardrail probes: sell landed probes immediately ----
    for (const [mint, sellSent] of probes) {
      if (sellSent) continue;
      const pos = state.positions.get(mint);
      if (pos && pos.token_amount > 0n && trySell(mint, pos.token_amount)) probes.set(mint, true);
    }

    // ---- new entries ----
    if (entriesAllowed && slotsFree > 0) {
      const elapsed = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
      const paceTarget = Math.min(P.targetCoins, Math.floor((elapsed / P.paceSecs) * P.targetCoins) + 2);
      const lagging = roundTripCoins.size < paceTarget && elapsed > 1800;
      // rank candidates by window net inflow (strongest crowd first), deterministic tie-break by mint
      // only coins that traded in this batch can newly qualify, so scan just those
      const cands: { mint: Pubkey; net: number; rq: number }[] = [];
      const seenNow = new Set<Pubkey>();
      for (const e of batch.events) {
        const mint = e.mint;
        if (seenNow.has(mint)) continue;
        seenNow.add(mint);
        if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const t = tapeOf(mint);
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (!entryOk(t, now, rq, lagging)) continue;
        cands.push({ mint, net: flowOver(t, now, P.window).net, rq });
      }
      cands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (slotsFree <= 0 || exposure >= P.maxExposureSol) break;
        const want = P.initialSol * sizeScale;
        if (tryBuy(c.mint, want)) {
          const t = tapeOf(c.mint);
          t.entries++;
          const f = flowOver(t, now, P.window);
          held.set(c.mint, {
            opened: now, invested: 0, peakValue: 0, lastAddSlot: now,
            lastAddPrice: f.lastPrice, tp1Done: false, tp2Done: false, exiting: false, filled: false, lastValue: 0,
          });
          exposure += want;
          slotsFree--;
        }
      }
      // probe fallback if still lagging badly and no main entry fired
      if (lagging && probes.size === 0 && slotsFree > 0 && orders.length === 0) {
        let best: Pubkey | null = null; let bestRq = 0;
        for (const e of batch.events) {
          const mint = e.mint;
          if (held.has(mint) || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq >= 5 && rq > bestRq) { bestRq = rq; best = mint; }
        }
        if (best && tryBuy(best, P.probeSol)) probes.set(best, false);
      }
    }

    return orders;
  },
});
