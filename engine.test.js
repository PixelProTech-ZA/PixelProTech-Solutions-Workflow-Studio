import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkflow, resolve, evalCondition, runWorkflow, resetFailed, checkUrl } from './engine.js';
import { makeIo } from './worker.js';

const step = (id, type, config, extra = {}) => ({ id, name: id, type, config, ...extra });
const wf = (steps) => ({ schema: 1, name: 'T', steps });
const base = () => wf([
  step('in', 'manual_input', { fields: [{ name: 'amount', type: 'number', required: true }] }),
  step('chk', 'condition', { left: '{{input.amount}}', op: 'gt', right: '100' }, { needs: ['in'] }),
  step('big', 'template', { template: 'Large {{input.amount}}' }, { needs: ['chk'], when: { step: 'chk', branch: true } }),
  step('small', 'template', { template: 'Small {{input.amount}}' }, { needs: ['chk'], when: { step: 'chk', branch: false } }),
  step('out', 'output', { template: 'done' }, { needs: ['in'] }),
]);
const newRun = (input) => ({ id: 'r1', input, status: 'pending', steps: {}, approved: [] });

test('schema validation blocks missing and mistyped values', () => {
  assert.deepEqual(validateWorkflow(base()), []);
  assert.ok(validateWorkflow(wf([step('a', 'template', {}), step('o', 'output', { template: 'x' })])).some(e => /template is required/.test(e)));
  assert.ok(validateWorkflow(wf([step('a', 'http_request', { url: 'https://x', method: 'PUT' })])).some(e => /GET or POST/.test(e)));
  assert.ok(validateWorkflow(wf([step('a', 'template', { template: 'x' }, { needs: ['later'] })])).some(e => /earlier step/.test(e)));
  assert.ok(validateWorkflow(wf([step('a', 'http_request', { url: 'https://x', method: 'GET', credential: 'ghp_realtoken123' })])).some(e => /never a token/.test(e)));
  assert.ok(validateWorkflow({ schema: 2 }).length);
});

test('conditions: true, false, missing, invalid', () => {
  const ctx = { input: { n: '150', s: 'abc' }, steps: {} };
  assert.equal(evalCondition({ left: '{{input.n}}', op: 'gt', right: '100' }, ctx), true);
  assert.equal(evalCondition({ left: '{{input.n}}', op: 'lt', right: '100' }, ctx), false);
  assert.equal(evalCondition({ left: '{{input.nope}}', op: 'exists' }, ctx), false);
  assert.equal(evalCondition({ left: '{{input.nope}}', op: 'not_exists' }, ctx), true);
  assert.throws(() => evalCondition({ left: '{{input.nope}}', op: 'equals', right: 'x' }, ctx), /Missing/);
  assert.throws(() => evalCondition({ left: '{{input.s}}', op: 'gt', right: '1' }, ctx), /Invalid number/);
  assert.equal(resolve('{{__proto__.x}} {{input.constructor}}', ctx).missing.length, 2);
});

test('executes in order, branches, records outcomes', async () => {
  const run = await runWorkflow(newRun({ amount: 150 }), base(), {});
  assert.equal(run.status, 'success');
  assert.equal(run.steps.big.status, 'success'); assert.equal(run.steps.small.status, 'skipped');
  const r2 = await runWorkflow(newRun({ amount: 5 }), base(), {});
  assert.equal(r2.steps.big.status, 'skipped'); assert.equal(r2.steps.small.output.text, 'Small 5');
  const r3 = await runWorkflow(newRun({}), base(), {});
  assert.equal(r3.status, 'failed'); assert.match(r3.steps.in.error, /Required input/);
});

test('POST step pauses for approval and cannot bypass it; retry never repeats a POST', async () => {
  let calls = 0; const io = { http: async () => { calls++; throw new Error('boom'); } };
  const w = wf([step('p', 'http_request', { url: 'https://api.example.com/x', method: 'POST', body: 'k=v' }), step('o', 'output', { template: 'ok' }, { needs: ['p'] })]);
  const run = await runWorkflow(newRun({}), w, io);
  assert.equal(run.status, 'waiting_approval'); assert.equal(calls, 0); assert.match(run.steps.p.preview, /POST https:\/\/api\.example\.com\/x/);
  run.approved.push('p'); run.steps.p = { status: 'pending' };
  await runWorkflow(run, w, io);
  assert.equal(calls, 1); assert.equal(run.status, 'failed');
  assert.throws(() => resetFailed(run, w, 'p'), /may already have taken effect/);
  assert.equal(calls, 1);
});

test('secrets are redacted from stored output', async () => {
  const w = wf([step('a', 'template', { template: 'key sk-abcdef123456 and Bearer abcdefghijkl' }), step('o', 'output', { template: 'x' })]);
  const run = await runWorkflow(newRun({}), w, {});
  assert.ok(!/sk-abc|abcdefghijkl/.test(JSON.stringify(run.steps)));
});

test('checkUrl blocks unsafe destinations', () => {
  const ok = ['api.example.com'];
  assert.equal(checkUrl('https://api.example.com/a', ok), null);
  for (const u of ['http://api.example.com', 'https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]', 'https://localhost', 'https://evil.com', 'https://a:b@api.example.com', 'x'])
    assert.notEqual(checkUrl(u, ok), null, u);
});

test('HTTP io handles timeout, non-2xx, malformed JSON, redirects, missing credential', async () => {
  const io = makeIo({ HTTP_ALLOWED_HOSTS: 'api.example.com' });
  const call = (extra = {}) => io.http({ method: 'GET', url: 'https://api.example.com/x', key: 'k', ...extra });
  globalThis.fetch = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(call(), /timed out/);
  globalThis.fetch = async () => new Response('no', { status: 500 });
  await assert.rejects(call(), /HTTP 500/);
  globalThis.fetch = async () => new Response('{bad', { status: 200, headers: { 'content-type': 'application/json' } });
  await assert.rejects(call(), /Malformed JSON/);
  globalThis.fetch = async () => new Response('', { status: 302, headers: { location: 'http://169.254.169.254' } });
  await assert.rejects(call(), /Redirects/);
  await assert.rejects(call({ credential: 'MISSING' }), /not configured/);
  await assert.rejects(call({ url: 'https://evil.com/' }), /allowlist/);
});

test('worker gates missing storage and blocks run of non-active workflow', async () => {
  const { default: w } = await import('./worker.js');
  const res = await w.fetch(new Request('https://a.test/api/workflows'), {});
  assert.equal(res.status, 503);
  const kvStore = new Map();
  const env = { STUDIO: { get: async k => kvStore.get(k) ?? null, put: async (k, v) => void kvStore.set(k, v), list: async () => ({ keys: [] }), delete: async () => {} } };
  const c = await (await w.fetch(new Request('https://a.test/api/workflows', { method: 'POST', body: JSON.stringify({ def: base() }) }), env)).json();
  const r = await w.fetch(new Request(`https://a.test/api/workflows/${c.id}/runs`, { method: 'POST', body: '{}' }), env);
  assert.equal(r.status, 409);
});
