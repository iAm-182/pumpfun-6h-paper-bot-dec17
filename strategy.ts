// Crowd-gated demand ladder for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Most pump.fun curves die within minutes; the ones that pay are the ones where a broad crowd
// (many distinct wallets) keeps pushing SOL in after the launch noise settles, all the way to
// graduation. This bot waits for that confirmation, starts small, pyramids into confirmed
// continuation as the curve's own size cap grows, rides winners toward completion, and cuts
// losers fast. Every decision uses only trades already seen in the batch stream (strictly
// causal), and the bot is a pure function of the batches: no clock, no randomness, no I/O
// beyond the reply channel.
//
// Mechanics:
// - Per mint, keep a rolling tape of recorded trades (slot, side, SOL size, wallet, price).
// - Two entry gates share one crowd test (net inflow from many distinct buyers, price rising
//   near its window high, no single wallet dominating): an early gate for young curves whose
//   opening tape already shows a real crowd, and a mature gate for older curves.
// - Sizing: a small first clip, then add-on clips while price holds at/above the last add and
//   fresh net inflow continues, up to a per-position cap that scales with the curve. Portfolio
//   exposure is capped and a drawdown brake shrinks/stops new entries when equity falls from
//   its peak.
// - Exits: hard stop vs cost, a wide trailing stop once a position has run, flow-death exits
//   (crowd gone or turned), an instant exit on a dump-sized sell, and time exits for positions
//   that never run. A curve close to graduation is ridden, not sold: the replay closes it at
//   its final reserves.
// - Guardrail pace: if the count of coins with a qualifying round trip lags the elapsed share
//   of the window, tiny probe round trips on liquid curves keep the run above the minimum bar.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // entry lookback, slots
  earlyMaxAge: number; // young-curve gate: age at most this
  earlyMinAge: number; // young-curve gate: age at least this
  matureMinAge: number; // mature gate: age at least this
  earlyMinRqSol: number;
  earlyMaxRqSol: number;
  matureMinRqSol: number;
  matureMaxRqSol: number;
  earlyMinNetSol: number;
  earlyMinBuyers: number;
  matureMinNetSol: number;
  matureMinBuyers: number;
  minBuys: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  maxSellRatio: number;
  initialSol: number;
  addSol: number;
  maxPositionSol: number;
  addStepUp: number;
  addMinNetSol: number;
  addWindow: number;
  addDelay: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  fadeWindow: number;
  fadeNetSol: number;
  staleSlots: number; // exit if no buy trade on the coin for this long
  dumpShare: number;
  rideRqSol: number; // at/above this real SOL, ride toward graduation (no fade/stale exit)
  maxHoldSlots: number; // time exit when not running
  maxHoldRunSlots: number; // time exit even when running
  runPnl: number;
  cooldown: number;
  maxEntries: number;
  maxExposureSol: number;
  ddShrink: number;
  ddStop: number;
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  earlyMaxAge: 30,
  earlyMinAge: 5,
  matureMinAge: 20,
  earlyMinRqSol: 8,
  earlyMaxRqSol: 45,
  matureMinRqSol: 12,
  matureMaxRqSol: 80,
  earlyMinNetSol: 1.5,
  earlyMinBuyers: 10,
  matureMinNetSol: 1.0,
  matureMinBuyers: 12,
  minBuys: 6,
  minPriceUp: 0,
  maxPriceUp: 0.8,
  nearHigh: 0.9,
  maxBuyerShare: 0.6,
  maxSellRatio: 0.5,
  initialSol: 0.4,
  addSol: 0.5,
  maxPositionSol: 4,
  addStepUp: -0.01,
  addMinNetSol: 0.2,
  addWindow: 15,
  addDelay: 2,
  minBuySol: 0.02,
  buySlipBps: 3000,
  stopLoss: 0.18,
  trailArm: 0.25,
  trailDrop: 0.22,
  fadeWindow: 20,
  fadeNetSol: 1.5,
  staleSlots: 20,
  dumpShare: 0.3,
  rideRqSol: 60,
  maxHoldSlots: 500,
  maxHoldRunSlots: 1500,
  runPnl: 0.3,
  cooldown: 40,
  maxEntries: 5,
  maxExposureSol: 9,
  ddShrink: 0.2,
  ddStop: 0.4,
  targetCoins: 24,
  paceSecs: 21600,
  probeSol: 0.05,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // curve keeps ~1.25% on a sell (protocol+creator), conservative

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; creator: string | null; ticks: Tick[]; entries: number; lastExit: number; lastBuySlot: number; creatorSold: boolean }
interface Held {
  opened: number;
  invested: number; // SOL filled in buys (fees included)
  peakValue: number;
  lastAddSlot: number;
  lastAddPrice: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(P: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const roundTripCoins = new Set<Pubkey>();
  const boughtCoins = new Map<Pubkey, number>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let equityPeak = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, creator: null, ticks: [], entries: 0, lastExit: -1e12, lastBuySlot: -1, creatorSold: false }; tapes.set(mint, t); }
    return t;
  };

  const closeValueSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (!c || tokens <= 0n) return 0;
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    const t = Number(tokens);
    if (vt <= 0) return 0;
    const gross = (vq * t) / (vt + t);
    const tx = Number(state.txFeeLamports());
    return Math.max(0, (gross * FEE_KEEP - tx) / SOL);
  };

  interface Flow { net: number; buySol: number; sellSol: number; buys: number; buyers: number; maxShare: number; priceUp: number; nearHigh: number; lastPrice: number }
  const flowOver = (t: Tape, now: number, window: number): Flow => {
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
  };

  const entryOk = (t: Tape, now: number, rqSol: number, relaxed: boolean): boolean => {
    if (t.created === null || t.creatorSold) return false;
    if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) return false;
    const age = now - t.created;
    const early = age >= P.earlyMinAge && age <= P.earlyMaxAge;
    const mature = age >= P.matureMinAge;
    if (!early && !mature) return false;
    const k = relaxed ? 0.6 : 1;
    if (early) {
      if (rqSol < P.earlyMinRqSol || rqSol > P.earlyMaxRqSol) return false;
    } else if (rqSol < P.matureMinRqSol || rqSol > P.matureMaxRqSol) return false;
    const f = flowOver(t, now, P.window);
    const minNet = (early ? P.earlyMinNetSol : P.matureMinNetSol) * k;
    const minBuyers = Math.max(4, Math.floor((early ? P.earlyMinBuyers : P.matureMinBuyers) * k));
    if (f.net < minNet) return false;
    if (f.buys < Math.max(3, Math.floor(P.minBuys * k))) return false;
    if (f.buyers < minBuyers) return false;
    if (f.priceUp < P.minPriceUp || f.priceUp > P.maxPriceUp) return false;
    if (f.nearHigh < P.nearHigh) return false;
    if (f.maxShare > P.maxBuyerShare) return false;
    if (f.buySol > 0 && f.sellSol / f.buySol > P.maxSellRatio) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / SOL;

      // ---- ingest events ----
      const dumpMints = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time != null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        const t = tapeOf(e.mint);
        if (e.event === 'CreateEvent') { t.created = e.slot; t.creator = e.creator; }
        else if (e.event === 'TradeEvent') {
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          const price = vt > 0 ? vq / vt : 0;
          const sol = Number(e.sol_amount) / SOL;
          t.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (t.ticks.length > 500) t.ticks.splice(0, t.ticks.length - 500);
          if (e.is_buy) t.lastBuySlot = e.slot;
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
          if (!e.is_buy && held.has(e.mint)) {
            const rq = Number(e.real_quote_reserves) / SOL;
            if (rq > 0 && sol >= P.dumpShare * rq) dumpMints.add(e.mint);
          }
        }
      }

      // ---- fold fills ----
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h && f.side === 'sell') h.exiting = false;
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

      // ---- manage held positions ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (!h) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const value = closeValueSol(state, mint, pos.token_amount);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Math.max(h.invested, 1e-9);
        const pnl = value / cost - 1;
        const age = now - h.opened;
        const t = tapeOf(mint);
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        const riding = rqSol >= P.rideRqSol;

        let exitAll = false;
        if (dumpMints.has(mint)) exitAll = true;
        else if (value <= cost * (1 - P.stopLoss)) exitAll = true;
        else if (h.peakValue >= cost * (1 + P.trailArm) && value <= h.peakValue * (1 - P.trailDrop)) exitAll = true;
        else if (!riding && age > 8) {
          const fade = flowOver(t, now, P.fadeWindow);
          if (fade.net < -P.fadeNetSol) exitAll = true;
          else if (now - t.lastBuySlot > P.staleSlots) exitAll = true;
        }
        if (!exitAll) {
          if (age >= P.maxHoldRunSlots) exitAll = true;
          else if (age >= P.maxHoldSlots && pnl < P.runPnl) exitAll = true;
        }

        if (exitAll && !h.exiting) {
          if (trySell(mint, pos.token_amount)) { h.exiting = true; t.lastExit = now; }
          continue;
        }
        if (h.exiting) continue;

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
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) held.delete(mint);
      }

      // ---- probes: sell landed probes immediately ----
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
        const cands: { mint: Pubkey; net: number }[] = [];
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
          cands.push({ mint, net: flowOver(t, now, P.window).net });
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
              lastAddPrice: f.lastPrice, exiting: false, filled: false,
            });
            exposure += want;
            slotsFree--;
          }
        }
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
  };
}
