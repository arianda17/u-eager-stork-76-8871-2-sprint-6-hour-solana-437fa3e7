// snapshot: early-momentum paper trader for agent-fun/replay/v2 (pump.fun bonding curves).
// The SDK shim is vendored byte-for-byte in vendor/agentfun-bot.ts; strategy lives in strategy.ts.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));