import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPractice, checkVersions, verdict } from '../src/learncheck.js';
const trainer = { configured: true, registry: { active: 3, versions: [{
  version: 3, recipeKey: 'A', decision: 'promoted', at: '2025-01-01', probation: { trainedAt: 'one' },
  forward: { result: { passed: true } },
}] } };
const trade = (i) => ({ agent: { recipe: 'A', version: 'one' }, mode: 'paper',
  openedAt: '2025-02-02', closedAt: '2025-02-03', pnlPct: i%2 ? 1 : -1 });
test('onzekere praktijk, verouderde versie en afzonderlijke modi', () => {
  const trades = Array.from({length: 40}, (_, i) => trade(i));
  assert.equal(checkPractice({ trainer, trades }).status, 'warn');
  for (const t of trades.slice(0,20)) t.mode = 'live';
  assert.equal(checkPractice({ trainer, trades }).status, 'warn');
  for (const t of trades) t.agent.version = 'old';
  assert.equal(checkPractice({ trainer, trades }).status, 'nodata');
});
test('een stijgende trend alleen is geen bewijs', () => {
  assert.equal(verdict(['training','trend'].map(key => ({ key, status: 'ok' }))).key, 'learning');
  const registry = { ...trainer.registry, forward: { active: 3, status: 'waiting', key: 'B', until: '2027-01-01' } };
  assert.match(checkVersions({ trainer: { configured: true, registry } }).text, /2027-01-01/);
});
