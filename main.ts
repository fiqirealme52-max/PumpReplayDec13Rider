// Entry point: hand the Diversified Launch Rider strategy to the vendored
// replay shim, which owns the stdin/stdout wire protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

try {
  await runBot(createStrategy());
} catch (error) {
  // stdout carries protocol replies only; diagnostics go to stderr.
  console.error('launch rider stopped:', error);
  process.exitCode = 1;
}
