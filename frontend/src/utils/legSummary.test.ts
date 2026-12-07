/**
 * Run: npx --yes tsx src/utils/legSummary.test.ts
 */
import { formatDuration, railConnectionLabel } from './legSummary';

const t = (key: string) =>
  ({
    direct: 'Direct',
    stop: 'stop',
    stops: 'stops',
    connection_unclear: 'Connection',
  }[key] || key);

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

assert(formatDuration(18 * 60 + 20) === '18h 20m', 'formatDuration');
assert(railConnectionLabel({ stopsCount: 0, durationMinutes: 0 }, t) === 'Direct', 'direct');
assert(
  railConnectionLabel({ stopsCount: 0, durationMinutes: 200 }, t, { selfTransfer: true }) === 'Connection',
  'self-transfer zero-stop is not Direct',
);

assert(
  railConnectionLabel({ stopsCount: 1, durationMinutes: 18 * 60 + 20 }, t) === '1 stop · 18h 20m',
  'single-stop rail shows total leg duration',
);

assert(
  railConnectionLabel(
    {
      stopsCount: 2,
      // Total door-to-door time — not the sum of MAD+ATH waits.
      durationMinutes: 11 * 60 + 30,
    },
    t,
  ) === '2 stops · 11h 30m',
  'multi-stop rail shows total leg duration',
);

assert(
  railConnectionLabel({ stopsCount: 1, durationMinutes: 0 }, t) === '1 stop',
  'stops only when duration missing',
);

console.log('legSummary.test.ts: OK');
