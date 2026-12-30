#!/usr/bin/env node
import { main } from '../src/launcher.mjs';

main().catch((e) => {
  process.stderr.write(`[cyclade-blood] fatal: ${(e && e.stack) || e}\n`);
  process.exit(1);
});
