// Pump.fun bot sprint entry: a seasoned-breakout paper trader.
//
// Wiring only — all decisions live in strategy.ts. The bot reads the
// agent-fun/replay/v2 stream through the vendored shim, answers one reply
// per batch, and never touches the clock, the environment or Math.random.

import { runBot } from './vendor/makefun-bot.ts';
import { SeasonedBreakout } from './strategy.ts';

const brain = new SeasonedBreakout();

await runBot({
  onBatch(state, batch) {
    return brain.decide(state, batch);
  },
});
