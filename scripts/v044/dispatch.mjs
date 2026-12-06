/**
 * V0.4.4 ops — manual engine queue tick (same batch the 5-minute scheduler
 * runs). Used when GitHub schedule ticks are delayed; safe to call any time:
 * with no due jobs it is a no-op.
 */
import { cronDispatch, record, finish } from './lib.mjs';

const result = await cronDispatch();
record('C1 cron dispatch', String(result.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${result.status} ${JSON.stringify(result.json).slice(0, 300)}`);
finish();
