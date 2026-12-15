// Entrypoint: wire the SecondWave strategy to the replay harness.
//
// The harness speaks NDJSON on stdin/stdout: one hello line, then a batch
// per slot, then done. For every batch we reply with exactly one line
// echoing its seq and carrying our orders for that slot (possibly none).
// The vendored shim owns that wire protocol and keeps BotState current;
// this file only decides which orders to send, with the parameter set
// chosen from dev-window replay tuning (see README for the numbers):
// a deeper pullback and a tighter reclaim band than the first draft,
// because shallower shakeouts kept catching falling knives on dev data.

import { runBot } from './vendor/makefun-bot.ts';
import { SecondWave, DEFAULT_PARAMS } from './strategy.ts';

const strategy = new SecondWave({
  ...DEFAULT_PARAMS,
  pullbackMin: 0.18, // trough at least 18% under the recent high
  reclaimMin: 0.03, // buy the reclaim once price is 3% off the trough...
  reclaimMax: 0.08, // ...but not after it has already run 8%
  tapeMaxVolFracOfReserve: 0.7, // quiet tape: 15m volume under 0.7x reserve
  takeProfit: 1.20,
  stopLoss: 0.89,
  sizeFracOfReserve: 0.0098, // ~1% of real reserve, under the 100 bps cap
  sizeCapSol: 0.65,
  scalpSol: 0.0115, // just over the 0.01 SOL round-trip guardrail floor
});

await runBot({
  onHello(_state) {
    // Nothing to seed: the strategy is fully deterministic from the event
    // stream itself (slot and block_time are its only clock).
  },
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(_state, _done) {
    // The harness flattens anything left; we already self-flatten before
    // the end of each 6h cycle, so there is nothing to do here.
  },
});
