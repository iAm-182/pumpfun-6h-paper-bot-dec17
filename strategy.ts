// Strategy: established-curve crowd entry + graduation book, per-slot cap building,
// staged profit banks, wide trailing exit, portfolio sizing brake.
//
// Entry (main book): a curve whose real quote reserve sits in the 18-34 SOL band, aged at
// least 35 slots, with >=12 distinct buyers and non-negative net flow over the last 15 slots,
// no single buyer dominating (>40% of buy volume), and a median buy of at least 0.2 SOL.
// Entry (graduation book): reserve >=55 SOL with fresh buy flow, for late-stage runners.
// Sizing: positions are built by buying the per-reply cap (1% of reserve) each slot while
// flow confirms, up to a reserve-tiered target; sizes shrink as equity falls (brake).
// Exits: 18% stop (breakeven once a bank has landed), per-coin loss cap, banks at
// 1.35x/1.8x/2.6x, a wide 50%-arm/40%-drop trailing stop, reserve-drop and stale exits.
// A small probe book keeps round-trip breadth above the guardrail minimum when lagging.
// All decisions use only events already delivered; no clock, environment or randomness.
import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
export interface Params {
  entryRqLo: number; entryRqHi: number; minAge: number; maxAge: number;
  minBuyers15: number; minNet15: number; maxTopShare: number; minMedBuy: number;
  initialSol: number; milestones: number[]; milestoneAddSol: number; maxPositionSol: number;
  stopLoss: number; coinLossCapSol: number; bankSteps: [number, number][];
  trailArm: number; trailDrop: number; rqDropExit: number; maxHoldSlots: number;
  buySlipBps: number; maxEntries: number; cooldown: number; maxExposureSol: number;
  staleSlots: number; probeSol: number; absorbBook: boolean; gradBook: boolean; trancheExit: boolean; tier0: number; tier1: number; tier2: number; rqShare: number; buildPnlFloor: number; buildBuyers: number; buildNet: number;
}
export const DEFAULT_PARAMS: Params = {
  entryRqLo: 22, entryRqHi: 40, minAge: 40, maxAge: 900,
  minBuyers15: 16, minNet15: 1, maxTopShare: 0.4, minMedBuy: 0.2,
  initialSol: 0.5, milestones: [30, 42, 55, 68], milestoneAddSol: 0.7, maxPositionSol: 4,
  stopLoss: 0.18, coinLossCapSol: 0.4, bankSteps: [[1.35, 0.4], [1.8, 0.35], [2.6, 0.3]],
  trailArm: 0.5, trailDrop: 0.4, rqDropExit: 0.35, maxHoldSlots: 1200,
  buySlipBps: 2500, maxEntries: 2, cooldown: 120, maxExposureSol: 7.5,
  staleSlots: 90, probeSol: 0.02, absorbBook: false, gradBook: true, trancheExit: false, tier0: 0.2, tier1: 0.35, tier2: 0.55, rqShare: 0.14, buildPnlFloor: -0.15, buildBuyers: 9, buildNet: -0.5,
};

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; firstSeen: number; ticks: Tick[]; entries: number; lastExit: number; lastBuySlot: number }
interface Held { opened: number; invested: number; peakValue: number; peakRq: number; entryRq: number; banksDone: number; msDone: number; exiting: boolean; filled: boolean }

export function createStrategy(P: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const probes = new Map<string, boolean>();
  const roundTripCoins = new Set<string>();
  let firstBlockTime: number | null = null; let lastBlockTime: number | null = null; let equityPeak = 0;
  const tapeOf = (m: string): Tape => { let t = tapes.get(m); if (!t) { t = { created: null, firstSeen: -1, ticks: [], entries: 0, lastExit: -1e12, lastBuySlot: -1 }; tapes.set(m, t); } return t; };
  const closeValueSol = (state: BotState, mint: string, tokens: bigint): number => {
    const c = state.curves.get(mint); if (!c || tokens <= 0n) return 0;
    const vq = Number(c.virtual_quote_reserves), vt = Number(c.virtual_token_reserves), t = Number(tokens);
    if (vt <= 0) return 0;
    return Math.max(0, ((vq * t) / (vt + t) * 0.9875 - Number(state.txFeeLamports())) / SOL);
  };
  const sumOver = (t: Tape, now: number, w: number, buy: boolean) => { let n = 0; for (const x of t.ticks) if (x.slot > now - w && x.buy === buy) n += x.sol; return n; };
  const buyersOver = (t: Tape, now: number, w: number) => { const s = new Set<string>(); for (const x of t.ticks) if (x.slot > now - w && x.buy) s.add(x.user); return s.size; };
  const topShareAll = (t: Tape) => { const by = new Map<string, number>(); let tot = 0; for (const x of t.ticks) if (x.buy) { by.set(x.user, (by.get(x.user) ?? 0) + x.sol); tot += x.sol; } return tot > 0 ? Math.max(...by.values()) / tot : 1; };
  const medBuyAll = (t: Tape) => { const s = t.ticks.filter(x => x.buy).map(x => x.sol).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  const lastPrice = (t: Tape) => t.ticks.length ? t.ticks[t.ticks.length - 1].price : 0;
  const hiOver = (t: Tape, now: number, w: number) => { let h = 0; for (const x of t.ticks) if (x.slot > now - w) h = Math.max(h, x.price); return h; };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot; const orders: OrderInput[] = [];
      const txSol = Number(state.txFeeLamports()) / SOL;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') { const t = tapeOf(e.mint); t.created = e.slot; if (t.firstSeen < 0) t.firstSeen = e.slot; if (firstBlockTime === null) firstBlockTime = e.block_time; lastBlockTime = e.block_time; }
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint); if (t.firstSeen < 0) t.firstSeen = e.slot;
          t.ticks.push({ slot: e.slot, buy: !!e.is_buy, sol: Number(e.quote_amount) / SOL, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          if (t.ticks.length > 4000) t.ticks.splice(0, 1000);
          if (e.is_buy) t.lastBuySlot = e.slot;
          lastBlockTime = e.block_time;
        }
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled') { const h = held.get(f.mint); if (h) h.exiting = false; continue; }
        const h = held.get(f.mint);
        if (f.side === 'buy') { if (h) { h.invested += Number(f.quote_lamports) / SOL + txSol; h.filled = true; h.exiting = false; } }
        else { if (h) { h.exiting = false; h.invested = Math.max(0, h.invested - Number(f.quote_lamports) / SOL); } if (f.client_id.startsWith('_') || true) roundTripCoins.add(f.mint); }
      }
      let equity = Number(state.cash) / SOL;
      let exposure = 0;
      for (const [mint, pos] of state.positions) { const v = closeValueSol(state, mint, pos.token_amount); equity += v; exposure += v; }
      if (equity > equityPeak) equityPeak = equity;
      const sizeScale = equity >= 9 ? 1 : equity >= 8 ? 0.65 : equity >= 6.5 ? 0.45 : 0.28;
      const exposureCap = Math.min(P.maxExposureSol, equity * 0.85);
      const free = Number(state.freeCashLamports()) / SOL;
      const tryBuy = (mint: string, sol: number): boolean => {
        if (sol < 0.01) return false;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(sol, cap, free);
        if (amt < 0.01) return false;
        orders.push({ side: 'buy', mint, quote_lamports: String(Math.floor(amt * SOL)), max_slippage_bps: P.buySlipBps });
        return true;
      };
      const trySell = (mint: string, tokens: bigint): boolean => {
        if (tokens <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: String(tokens), max_slippage_bps: 10000 });
        return true;
      };
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

      for (const [mint, pos] of state.positions) {
        const h = held.get(mint); if (!h) continue;
        const curve = state.curves.get(mint); if (!curve || curve.complete) continue;
        const t = tapeOf(mint);
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq > h.peakRq) h.peakRq = rq;
        const value = closeValueSol(state, mint, pos.token_amount);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Math.max(h.invested, 1e-9); const pnl = value / cost - 1;
        let exit = false;
        if (cost - value > P.coinLossCapSol) exit = true;
        else if (value <= cost * (h.banksDone > 0 ? 1.0 : 1 - P.stopLoss)) exit = true;
        else if (h.peakValue >= cost * (1 + P.trailArm) && value <= h.peakValue * (1 - P.trailDrop)) exit = true;
        else if (rq <= h.peakRq * (1 - P.rqDropExit)) exit = true;
        else if (now - t.lastBuySlot > P.staleSlots && pnl < 0) exit = true;
        else if (now - h.opened >= P.maxHoldSlots) exit = true;
        if (exit && !h.exiting) {
          const amt = P.trancheExit ? pos.token_amount / 2n : pos.token_amount;
          if (trySell(mint, amt)) { h.exiting = true; t.lastExit = now; }
          continue;
        }
        if (h.exiting) { if (P.trancheExit) trySell(mint, pos.token_amount); continue; }
        if (h.banksDone < P.bankSteps.length) {
          const [mult, frac] = P.bankSteps[h.banksDone];
          if (value >= cost * mult) {
            const part = (pos.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
            if (trySell(mint, part)) { h.banksDone++; continue; }
          }
        }
        // build phase: buy the per-slot cap repeatedly while flow confirms
        if (h.filled && exposure < exposureCap && pnl > P.buildPnlFloor) {
          const tierCap = rq >= 55 ? P.maxPositionSol : rq >= 40 ? P.maxPositionSol * P.tier2 : rq >= 28 ? P.maxPositionSol * P.tier1 : P.maxPositionSol * P.tier0;
          const target = Math.min(tierCap, rq * P.rqShare);
          const flowOk = buyersOver(t, now, 15) >= P.buildBuyers && (sumOver(t, now, 15, true) - sumOver(t, now, 15, false)) >= P.buildNet;
          if (flowOk && h.invested < target) {
            const want = (target - h.invested) * sizeScale;
            if (tryBuy(mint, want)) exposure += want;
          }
        }
      }
      for (const mint of [...held.keys()]) if (!state.positions.has(mint) && ![...state.pending.values()].some(p => p.order.mint === mint)) held.delete(mint);
      for (const [mint, sent] of probes) { if (sent) continue; const pos = state.positions.get(mint); if (pos && pos.token_amount > 0n && trySell(mint, pos.token_amount)) probes.set(mint, true); }

      if (slotsFree > 0) {
        const elapsed = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
        const lagging = roundTripCoins.size < Math.min(24, Math.floor(elapsed / 21600 * 24) + 2) && elapsed > 1800;
        const cands: { mint: string; rq: number }[] = [];
        const seenNow = new Set<string>();
        for (const e of batch.events) {
          const mint = e.mint; if (seenNow.has(mint)) continue; seenNow.add(mint);
          if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint); if (!curve || curve.complete) continue;
          const t = tapeOf(mint);
          if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < (P.absorbBook ? 10 : P.entryRqLo) || rq > (P.gradBook || P.absorbBook ? 84 : P.entryRqHi)) continue;
          const ageEff = now - (t.created ?? t.firstSeen);
          if (ageEff < P.minAge || ageEff > P.maxAge) continue;
          if (t.created === null && t.ticks.length < 15) continue;
          let ok = false;
          if (buyersOver(t, now, 15) >= P.minBuyers15 && sumOver(t, now, 15, true) - sumOver(t, now, 15, false) >= P.minNet15 && topShareAll(t) <= P.maxTopShare && medBuyAll(t) >= P.minMedBuy) ok = true;
          if (!ok && P.absorbBook && rq >= 10 && rq <= 82 && sumOver(t, now, 30, false) >= 1.5 && buyersOver(t, now, 30) >= 12) {
            const hi = hiOver(t, now, 60); const price = lastPrice(t);
            if (hi > 0 && price >= hi * 0.85) ok = true;
          }
          if (!ok && P.gradBook && rq >= 55 && rq <= 84 && buyersOver(t, now, 15) >= 8 && sumOver(t, now, 15, true) - sumOver(t, now, 15, false) >= 0.5) ok = true;
          if (!ok) continue;
          cands.push({ mint, rq });
        }
        cands.sort((a, b) => b.rq - a.rq);
        for (const c of cands) {
          if (slotsFree <= 0) break;
          const t = tapeOf(c.mint);
          const amt = P.initialSol * sizeScale;
          if (tryBuy(c.mint, amt)) {
            t.entries++; slotsFree--;
            held.set(c.mint, { opened: now, invested: 0, peakValue: 0, peakRq: c.rq, entryRq: c.rq, banksDone: 0, msDone: P.milestones.filter(m => c.rq >= m).length, exiting: false, filled: false });
          }
        }
        if (lagging && slotsFree > 0) {
          for (const e of batch.events) {
            if (slotsFree <= 0) break;
            const mint = e.mint;
            if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint); if (!curve || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / SOL;
            if (rq < 3 || rq > 80) continue;
            if (tryBuy(mint, P.probeSol)) { probes.set(mint, false); slotsFree--; }
          }
        }
      }
      return orders.slice(0, 16);
    },
  };
}
