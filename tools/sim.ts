// Local replay simulator for tuning on the kit dev dataset.
// Approximates the harness: orders decided on a batch for slot s fill two
// slots later against the then-current curve reserves, constant-product
// pricing on virtual reserves, 95+30 bps curve fees (fallback), base +
// priority tx fees per order. Failed-tx randomness is not modelled.
// Usage: node tools/sim.ts <kit-dataset-events-dir> [--fee-mult 2]
//        [--params '{"takeProfit":1.15}']

import { createReadStream, readdirSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, Fill, Hello, OrderInput } from '../vendor/makefun-bot.ts';
import { SecondWave, DEFAULT_PARAMS } from '../strategy.ts';

const args = process.argv.slice(2);
const eventsDir = args[0];
let feeMult = 1;
let paramOverrides: Record<string, number> = {};
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--fee-mult') feeMult = Number(args[++i]);
  if (args[i] === '--params') paramOverrides = JSON.parse(args[++i]);
}
const FEE = 0.0125 * feeMult;
const TX = 105_000 * feeMult;
const SOL = 1e9;

interface Curve { vq: number; vt: number; real: number; complete: boolean }
const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; cost: number }>();
let cash = 10 * SOL;
interface Queued { fillSlot: number; decidedSlot: number; id: string; order: OrderInput }
let queue: Queued[] = [];
let orderSeq = 0;
const closed: { mint: string; pnl: number; cost: number; t: number }[] = [];
let curTime = 0;
const rtBySlice: Set<string>[] = [new Set(), new Set(), new Set(), new Set()];
const roundTripCoins = new Set<string>();
const boughtMax = new Map<string, number>();

function resolve(q: Queued, slot: number): Fill {
  const o = q.order;
  const base: Fill = {
    client_id: q.id, mint: o.mint, side: o.side, status: 'rejected', reason: null,
    decided_slot: q.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
    fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true,
  };
  const c = curves.get(o.mint);
  if (!c || c.complete) { base.reason = 'token_complete'; return base; }
  if (o.side === 'buy') {
    const quote = Number(o.quote_lamports);
    if (quote > c.real * 0.01 + 1) { base.reason = 'max_order_size'; return base; }
    if (!positions.has(o.mint) && positions.size >= 5) {
      base.reason = 'max_open_positions'; return base;
    }
    if (cash < quote + TX) { base.reason = 'insufficient_cash'; return base; }
    const net = quote * (1 - FEE);
    const tokens = c.vt - (c.vt * c.vq) / (c.vq + net);
    c.vq += net; c.vt -= tokens; c.real += net;
    cash -= quote + TX;
    const pos = positions.get(o.mint) ?? { tokens: 0, cost: 0 };
    pos.tokens += tokens; pos.cost += quote + TX;
    positions.set(o.mint, pos);
    boughtMax.set(o.mint, Math.max(boughtMax.get(o.mint) ?? 0, quote));
    return {
      ...base, status: 'filled', quote_lamports: String(Math.floor(quote)),
      token_amount: String(Math.floor(tokens)),
      fee_lamports: String(Math.floor(quote * FEE)),
      tx_fee_lamports: String(Math.floor(TX)),
    };
  }
  const pos = positions.get(o.mint);
  const tokens = Math.min(Number(o.token_amount), pos?.tokens ?? 0);
  if (!pos || tokens <= 0) { base.reason = 'insufficient_tokens'; return base; }
  const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
  const proceeds = gross * (1 - FEE) - TX;
  c.vq -= gross; c.vt += tokens; c.real = Math.max(0, c.real - gross);
  cash += proceeds;
  const costShare = pos.cost * (tokens / pos.tokens);
  closed.push({ mint: o.mint, pnl: proceeds - costShare, cost: costShare, t: curTime });
  if ((boughtMax.get(o.mint) ?? 0) >= 10_000_000) { roundTripCoins.add(o.mint); if (startTime !== null) rtBySlice[Math.min(3, Math.max(0, Math.floor((curTime - startTime) / 21600)))].add(o.mint); }
  pos.tokens -= tokens; pos.cost -= costShare;
  if (pos.tokens <= 1) positions.delete(o.mint);
  return {
    ...base, status: 'filled', quote_lamports: String(Math.max(0, Math.floor(proceeds))),
    token_amount: String(Math.floor(tokens)),
    fee_lamports: String(Math.floor(gross * FEE)),
    tx_fee_lamports: String(Math.floor(TX)),
  };
}

const hello: Hello = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: '1',
  universe: {
    program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL',
    mayhem: 'excluded', exclude_cashback: true,
    sample: { hash: 'sha256', modulus: 1, residue: 0 },
  },
  capital: { lamports: '10000000000' },
  caps: {
    max_open_positions: 5, max_order_bps_of_real_reserve: 100,
    max_orders_per_batch: 16, shorts: false, leverage: false,
  },
  latency_slots: 2,
  fees: {
    protocol_bps_fallback: 95, creator_bps_fallback: 30,
    base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200,
  },
};
const state = new BotState(hello);
const strategy = new SecondWave({ ...DEFAULT_PARAMS, ...paramOverrides });

let seq = 0;
let startTime: number | null = null;
let peakEquity = 10;
let maxDrawdown = 0;
const sliceEquity: number[] = [10];
let nextSliceAt = 21600;

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c && c.vt > 0) eq += pos.tokens * (c.vq / c.vt);
  }
  return eq / SOL;
}

async function runBatch(slot: number, events: Batch['events']): Promise<void> {
  if (events.length && events[events.length-1].block_time) curTime = events[events.length-1].block_time!;
  const fills: Fill[] = [];
  const due = queue.filter((q) => q.fillSlot <= slot);
  queue = queue.filter((q) => q.fillSlot > slot);
  for (const q of due) fills.push(resolve(q, slot));
  const marks = [...positions.keys()].flatMap((mint) => {
    const c = curves.get(mint);
    if (!c) return [];
    return [{
      mint, slot,
      virtual_token_reserves: String(Math.floor(c.vt)),
      virtual_quote_reserves: String(Math.floor(c.vq)),
      real_token_reserves: '0',
      real_quote_reserves: String(Math.floor(c.real)),
    }];
  });
  const batch: Batch = {
    type: 'batch', seq: seq++, slot, events, marks, fills,
    account: {
      cash_lamports: String(Math.floor(cash)),
      positions: [...positions.entries()].map(([mint, p]) => ({
        mint, token_amount: String(Math.floor(p.tokens)),
        cost_lamports: String(Math.floor(p.cost)),
      })),
    },
  };
  state.applyBatch(batch);
  // Register pending orders with the shim state the way runBot would.
  const orders = strategy.onBatch(state, batch);
  for (const o of orders.slice(0, 16)) {
    const id = `o${++orderSeq}`;
    const wire = o.side === 'buy'
      ? { side: 'buy' as const, client_id: id, mint: o.mint, quote_lamports: String(o.quote_lamports), max_slippage_bps: o.max_slippage_bps }
      : { side: 'sell' as const, client_id: id, mint: o.mint, token_amount: String(o.token_amount), max_slippage_bps: o.max_slippage_bps };
    state.pending.set(id, { order: wire, seq: batch.seq, decided_slot: slot });
    queue.push({ fillSlot: slot + 2, decidedSlot: slot, id, order: o });
  }
  // Apply this slot's events to sim curves after decisions (fills at s+2
  // will see them), mirroring decision-time information.
  for (const e of events) {
    if (startTime === null && e.block_time) startTime = e.block_time;
    if (e.event === 'CreateEvent') {
      curves.set(e.mint, {
        vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
        real: 0, complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      curves.set(e.mint, {
        vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
        real: Number(e.real_quote_reserves), complete: curves.get(e.mint)?.complete ?? false,
      });
    } else if (e.event === 'CompleteEvent') {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
    }
  }
  const now = events.length && events[events.length - 1].block_time
    ? events[events.length - 1].block_time! : null;
  if (now !== null && startTime !== null) {
    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    while (now - startTime >= nextSliceAt && sliceEquity.length < 5) {
      sliceEquity.push(eq);
      nextSliceAt += 21600;
    }
  }
}

const files = readdirSync(eventsDir).filter((f) => f.endsWith('.ndjson.gz')).sort();
let curSlot: number | null = null;
let curEvents: Batch['events'] = [];
for (const f of files) {
  const rl = createInterface({ input: createReadStream(`${eventsDir}/${f}`).pipe(createGunzip()) });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (curSlot === null) curSlot = e.slot;
    if (e.slot !== curSlot) {
      await runBatch(curSlot, curEvents);
      curSlot = e.slot;
      curEvents = [];
    }
    curEvents.push(e);
  }
}
if (curSlot !== null) await runBatch(curSlot, curEvents);
// Resolve anything still in flight, then flatten at last marks.
for (const q of queue) resolve(q, curSlot ?? 0);
queue = [];
for (const [mint, pos] of [...positions.entries()]) {
  const c = curves.get(mint);
  if (!c || c.vt <= 0) continue;
  const gross = c.vq - (c.vq * c.vt) / (c.vt + pos.tokens);
  const proceeds = gross * (1 - FEE) - TX;
  cash += proceeds;
  closed.push({ mint, pnl: proceeds - pos.cost, cost: pos.cost, t: curTime });
  if ((boughtMax.get(mint) ?? 0) >= 10_000_000) roundTripCoins.add(mint);
  positions.delete(mint);
}
while (sliceEquity.length < 5) sliceEquity.push(cash / SOL);
const wins = closed.filter((c) => c.pnl > 0).length;
const slices: number[] = [];
for (let i = 1; i < 5; i++) slices.push(+(sliceEquity[i] - sliceEquity[i - 1]).toFixed(6));
console.log(JSON.stringify({
  feeMult,
  netPnlSol: +(cash / SOL - 10).toFixed(6),
  roundTripCoins: roundTripCoins.size,
  closedTrades: closed.length,
  wins, losses: closed.length - wins,
  maxDrawdownPct: +(maxDrawdown * 100).toFixed(3),
  slicePnlSol: slices,
  roundTripCoinsBySlice: rtBySlice.map((s) => s.size),
  mainPnlSol: +closed.filter((c) => c.cost > 0.05 * SOL)
    .reduce((a, c) => a + c.pnl, 0) / SOL,
  scalpPnlSol: +closed.filter((c) => c.cost <= 0.05 * SOL)
    .reduce((a, c) => a + c.pnl, 0) / SOL,
}, null, 2));
