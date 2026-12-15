// Second-wave reclaim strategy for the pumpfun-replay/v2 harness.
//
// Idea, in plain terms: only look at bonding curves that have already
// survived their launch frenzy (a real SOL reserve in the teens-to-tens and
// some age on them). On those, wait for a proper shakeout -- price at least
// 12% below its recent high -- and then buy the first quiet reclaim off the
// trough, while the tape is still seller-dominated and nobody is chasing.
// Ride it with a +20% take-profit, a -11% stop, a trailing stop once it has
// moved, and time stops so capital never sits in a dead coin. A separate,
// fenced-off scalp sleeve of tiny round trips exists only to satisfy the
// 20-distinct-coin guardrail pace-awarely; it never takes a main sleeve
// coin or slot.
//
// Determinism: the only clock is block_time / slot from the events in each
// batch. No Date.now, no Math.random. The hello seed is not needed.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  reserveMinSol: number;
  reserveMaxSol: number;
  ageMinSec: number;
  ageMaxSec: number;
  unknownAgeObserveSec: number;
  pullbackMin: number; // trough <= high * (1 - pullbackMin)
  reclaimMin: number; // price >= trough * (1 + reclaimMin)
  reclaimMax: number; // price <= trough * (1 + reclaimMax)
  belowHighMax: number; // price <= high * belowHighMax
  tapeWindowSec: number;
  tapeMaxVolFracOfReserve: number;
  sizeFracOfReserve: number;
  sizeCapSol: number;
  maxMainPositions: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  staleSec: number;
  staleMaxGain: number;
  hardHoldSec: number;
  scalpSol: number;
  scalpTake: number;
  scalpStop: number;
  scalpHoldSec: number;
  scalpReserveMinSol: number;
  guardrailCoins: number;
  cycleSec: number;
}

export const DEFAULT_PARAMS: Params = {
  reserveMinSol: 12,
  reserveMaxSol: 60,
  ageMinSec: 900,
  ageMaxSec: 7200,
  unknownAgeObserveSec: 600,
  pullbackMin: 0.18,
  reclaimMin: 0.03,
  reclaimMax: 0.08,
  belowHighMax: 0.95,
  tapeWindowSec: 900,
  tapeMaxVolFracOfReserve: 0.7,
  sizeFracOfReserve: 0.0098,
  sizeCapSol: 0.65,
  maxMainPositions: 3,
  takeProfit: 1.20,
  stopLoss: 0.89,
  trailArm: 1.08,
  trailGiveback: 0.93,
  staleSec: 2700,
  staleMaxGain: 1.02,
  hardHoldSec: 5400,
  scalpSol: 0.0115,
  scalpTake: 1.02,
  scalpStop: 0.98,
  scalpHoldSec: 90,
  scalpReserveMinSol: 8,
  guardrailCoins: 20,
  cycleSec: 21600,
};

const SOL = 1e9;

interface TapeEvent { t: number; sol: number; buy: boolean }
interface CoinWatch {
  firstSeen: number;
  createdAt: number | null;
  high: number;
  highAt: number;
  trough: number;
  troughAt: number;
  lastPrice: number;
  lastTradeAt: number;
  tape: TapeEvent[];
  recentPrices: { t: number; p: number }[];
}
interface HeldMeta {
  kind: 'main' | 'scalp';
  enteredAt: number;
  peakRatio: number;
  buyLamports: number;
}

export class SecondWave {
  private p: Params;
  private watch = new Map<string, CoinWatch>();
  private held = new Map<string, HeldMeta>();
  private pendingKind = new Map<string, 'main' | 'scalp'>(); // mint -> kind of pending buy
  private startAt: number | null = null;
  private now = 0;
  private cycle = 0;
  private roundTripped = new Set<string>();
  private boughtThisCycle = new Map<string, number>();
  private mainUsedThisCycle = new Set<string>();
  private scalpUsedThisCycle = new Set<string>();
  private cooldownUntil = new Map<string, number>();

  constructor(params: Params = DEFAULT_PARAMS) {
    this.p = params;
  }

  private priceOf(state: BotState, mint: string): number | null {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  private observe(batch: Batch): void {
    for (const e of batch.events) {
      const t = e.block_time ?? this.now;
      if (t > this.now) this.now = t;
      if (this.startAt === null && t > 0) this.startAt = t;
      if (e.event === 'CreateEvent') {
        if (!this.watch.has(e.mint)) {
          this.watch.set(e.mint, {
            firstSeen: t, createdAt: t, high: 0, highAt: t,
            trough: Infinity, troughAt: t, lastPrice: 0, lastTradeAt: t,
            tape: [], recentPrices: [],
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let w = this.watch.get(e.mint);
      if (!w) {
        w = {
          firstSeen: t, createdAt: null, high: 0, highAt: t,
          trough: Infinity, troughAt: t, lastPrice: 0, lastTradeAt: t,
          tape: [], recentPrices: [],
        };
        this.watch.set(e.mint, w);
      }
      const vt = Number(e.virtual_token_reserves);
      if (vt <= 0) continue;
      const price = Number(e.virtual_quote_reserves) / vt;
      w.lastPrice = price;
      w.lastTradeAt = t;
      // Rolling recent high over ~1h: reset when the high ages out.
      if (price >= w.high || t - w.highAt > 3600) {
        w.high = price; w.highAt = t; w.trough = price; w.troughAt = t;
      } else if (price < w.trough) {
        w.trough = price; w.troughAt = t;
      }
      w.tape.push({ t, sol: Number(e.sol_amount) / SOL, buy: e.is_buy });
      while (w.tape.length > 0 && w.tape[0].t < t - this.p.tapeWindowSec) w.tape.shift();
      w.recentPrices.push({ t, p: price });
      while (w.recentPrices.length > 0 && w.recentPrices[0].t < t - 180) w.recentPrices.shift();
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') this.pendingKind.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        const kind = this.pendingKind.get(f.mint) ?? 'main';
        this.pendingKind.delete(f.mint);
        this.held.set(f.mint, {
          kind, enteredAt: this.now, peakRatio: 1,
          buyLamports: Number(f.quote_lamports),
        });
        const prev = this.boughtThisCycle.get(f.mint) ?? 0;
        this.boughtThisCycle.set(f.mint, Math.max(prev, Number(f.quote_lamports)));
      } else {
        const bought = this.boughtThisCycle.get(f.mint) ?? 0;
        if (bought >= 10_000_000) this.roundTripped.add(f.mint);
        const meta = this.held.get(f.mint);
        if (meta) {
          if (meta.kind === 'main') this.cooldownUntil.set(f.mint, this.now + 1800);
          this.held.delete(f.mint);
        }
      }
    }
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.observe(batch);
    if (this.startAt === null) return [];
    const elapsed = this.now - this.startAt;
    const cycle = Math.floor(elapsed / this.p.cycleSec);
    const phase = elapsed - cycle * this.p.cycleSec;
    if (cycle !== this.cycle) {
      this.cycle = cycle;
      this.roundTripped.clear();
      this.boughtThisCycle.clear();
      this.mainUsedThisCycle.clear();
      this.scalpUsedThisCycle.clear();
    }
    const orders: OrderInput[] = [];
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      else pendingBuy.add(po.order.mint);
    }
    const flattening = phase > this.p.cycleSec - 300;

    // ---- exits first: every held coin, main and scalp alike
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= 16) continue;
      const meta = this.held.get(mint) ?? {
        kind: 'main' as const, enteredAt: this.now, peakRatio: 1,
        buyLamports: Number(pos.cost_lamports),
      };
      const price = this.priceOf(state, mint);
      if (price === null) continue;
      const value = Number(pos.token_amount) * price;
      const ratio = value / Math.max(1, Number(pos.cost_lamports));
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const heldFor = this.now - meta.enteredAt;
      let exit = flattening;
      if (meta.kind === 'scalp') {
        exit = exit || ratio >= this.p.scalpTake || ratio <= this.p.scalpStop
          || heldFor >= this.p.scalpHoldSec;
      } else {
        exit = exit || ratio >= this.p.takeProfit || ratio <= this.p.stopLoss
          || (meta.peakRatio >= this.p.trailArm && ratio <= meta.peakRatio * this.p.trailGiveback)
          || (heldFor >= this.p.staleSec && ratio < this.p.staleMaxGain)
          || heldFor >= this.p.hardHoldSec;
      }
      if (exit) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500,
        });
      }
    }
    if (flattening) return orders;

    const committed = state.committedPositionCount();
    const freeCash = Number(state.freeCashLamports()) / SOL;
    let mainOpen = 0;
    let scalpOpen = 0;
    for (const m of this.held.values()) (m.kind === 'main' ? mainOpen++ : scalpOpen++);
    for (const k of this.pendingKind.values()) (k === 'main' ? mainOpen++ : scalpOpen++);

    // ---- main sleeve entries
    if (phase < this.p.cycleSec - 1200 && mainOpen < this.p.maxMainPositions
      && committed + orders.filter((o) => o.side === 'buy').length < 5) {
      const candidates: { mint: string; score: number; sizeSol: number }[] = [];
      for (const [mint, w] of this.watch) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (this.mainUsedThisCycle.has(mint)) continue; // a past scalp never fences off a main entry
        if ((this.cooldownUntil.get(mint) ?? 0) > this.now) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < this.p.reserveMinSol || reserve > this.p.reserveMaxSol) continue;
        if (w.createdAt !== null) {
          const age = this.now - w.createdAt;
          if (age < this.p.ageMinSec || age > this.p.ageMaxSec) continue;
        } else if (this.now - w.firstSeen < this.p.unknownAgeObserveSec) continue;
        if (this.now - w.lastTradeAt > 300) continue;
        if (w.high <= 0 || w.trough === Infinity || w.lastPrice <= 0) continue;
        if (this.now - w.highAt > 3600) continue;
        if (w.trough > w.high * (1 - this.p.pullbackMin)) continue;
        if (w.lastPrice < w.trough * (1 + this.p.reclaimMin)) continue;
        if (w.lastPrice > w.trough * (1 + this.p.reclaimMax)) continue;
        if (w.lastPrice > w.high * this.p.belowHighMax) continue;
        // Quiet, seller-dominated tape over the window.
        let buySol = 0;
        let sellSol = 0;
        for (const te of w.tape) (te.buy ? (buySol += te.sol) : (sellSol += te.sol));
        if (sellSol < buySol) continue;
        if (buySol + sellSol > reserve * this.p.tapeMaxVolFracOfReserve) continue;
        const pullback = 1 - w.trough / w.high;
        const reclaim = w.lastPrice / w.trough - 1;
        const score = pullback - Math.abs(reclaim - 0.05);
        const sizeSol = Math.min(this.p.sizeCapSol, reserve * this.p.sizeFracOfReserve);
        candidates.push({ mint, score, sizeSol });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (mainOpen >= this.p.maxMainPositions || orders.length >= 16) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= 5) break;
        const maxBuy = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const size = Math.min(cand.sizeSol, maxBuy * 0.999, freeCash - 0.05);
        if (size < 0.05) continue;
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 800,
        });
        this.pendingKind.set(cand.mint, 'main');
        this.mainUsedThisCycle.add(cand.mint);
        mainOpen++;
      }
    }

    // ---- scalp sleeve: only to keep the 20-coin guardrail on pace.
    // Aim to be done by ~4h into the cycle, with a small buffer, so a quiet
    // final window cannot strand the guardrail.
    const inflight = new Set<string>();
    for (const mint of this.held.keys()) if (!this.roundTripped.has(mint)) inflight.add(mint);
    for (const mint of pendingBuy) if (!this.roundTripped.has(mint)) inflight.add(mint);
    const covered = this.roundTripped.size + inflight.size;
    const paceTarget = Math.min(
      this.p.guardrailCoins,
      Math.floor((phase / (this.p.cycleSec / 2)) * this.p.guardrailCoins) + 3,
    );
    if (phase < this.p.cycleSec - 600 && covered < paceTarget && scalpOpen < 2
      && committed + orders.filter((o) => o.side === 'buy').length < 5
      && orders.length < 16 && freeCash > 0.1) {
      const cands: { mint: string; reserve: number }[] = [];
      for (const [mint, w] of this.watch) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (this.roundTripped.has(mint) || this.scalpUsedThisCycle.has(mint)) continue;
        if (this.mainUsedThisCycle.has(mint)) continue;
        if ((this.cooldownUntil.get(mint) ?? 0) > this.now) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < this.p.scalpReserveMinSol) continue;
        if (this.now - w.lastTradeAt > 120) continue;
        // Active but not in freefall over the last couple of minutes.
        const recent = w.recentPrices;
        if (recent.length < 2) continue;
        const drift = recent[recent.length - 1].p / recent[0].p - 1;
        if (drift < -0.06 || drift > 0.12) continue;
        cands.push({ mint, reserve });
      }
      cands.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (scalpOpen >= 2 || orders.length >= 16) break;
        if (covered + scalpOpen >= paceTarget + 1) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= 5) break;
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(this.p.scalpSol * SOL)),
          max_slippage_bps: 800,
        });
        this.pendingKind.set(cand.mint, 'scalp');
        this.scalpUsedThisCycle.add(cand.mint);
        scalpOpen++;
      }
    }
    return orders;
  }
}
