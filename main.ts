// Entry point for the pump.fun 6H paper sprint bot. The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts and the wire protocol in the vendored shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
