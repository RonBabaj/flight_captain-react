#!/usr/bin/env node
/**
 * Regression: ResultsScreen must not call hooks after the FAILED early return.
 * That violated Rules of Hooks → React #300 → blank white Results (sess_dn9o2nrcpd49).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(__dirname, '../src/features/flight-search/screens/ResultsScreen.tsx');
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

const failedIdx = lines.findIndex((l) => /if\s*\(\s*status\s*===\s*'FAILED'\s*\)/.test(l));
if (failedIdx < 0) {
  console.error('check-results-hooks-order: FAILED early-return not found');
  process.exit(1);
}

const hookRe =
  /^\s*(?:const|let)\s+\w+[^=]*=\s*use(?:Memo|Callback|Effect|State|Ref|LayoutEffect)\b|^\s*useEffect\s*\(/;
const offenders = [];
for (let i = failedIdx + 1; i < lines.length; i++) {
  const line = lines[i];
  if (hookRe.test(line)) {
    offenders.push({ line: i + 1, text: line.trim() });
  }
}

if (offenders.length) {
  console.error('check-results-hooks-order: hooks after FAILED early return:');
  for (const o of offenders) console.error(`  L${o.line}: ${o.text}`);
  process.exit(1);
}

console.log(`check-results-hooks-order: OK (FAILED guard at L${failedIdx + 1}, 0 hooks after)`);
