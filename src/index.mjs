import { run } from './main.mjs';
run().catch(e => {
  console.log(`::error::${String(e?.message || e).replace(/\r?\n/g, ' ')}`);
  process.exitCode = 1;
});
