import { validateWorkflow, runWorkflow, resetFailed, checkUrl } from './engine.js';

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
class E extends Error { constructor(s, m) { super(m); this.status = s; } }
const hostList = env => (env.HTTP_ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const kv = env => { if (!env.STUDIO) throw new E(503, 'Storage not configured: bind a KV namespace named STUDIO (see README). Nothing can be saved until then.'); return env.STUDIO; };
const hits = new Map();
const MAX_BODY = 100000;

// Provider adapter. OpenRouter by default; any OpenAI-compatible base URL works via AI_BASE_URL.
async function callModel(env, messages) {
  if (!env.OPENROUTER_API_KEY || !env.OPENROUTER_MODEL) throw new E(503, 'AI is not configured: set OPENROUTER_MODEL and the secret OPENROUTER_API_KEY.');
  let r;
  try {
    r = await fetch((env.AI_BASE_URL || 'https://openrouter.ai/api/v1') + '/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.OPENROUTER_API_KEY, 'x-title': 'PixelProTech Workflow Studio' },
      body: JSON.stringify({ model: env.OPENROUTER_MODEL, messages, max_tokens: 1500 }),
    });
  } catch (e) { throw new Error(e.name === 'TimeoutError' ? 'AI provider timed out' : 'Could not reach the AI provider'); }
  if (r.status === 429) throw new Error('AI provider rate limit reached');
  if (!r.ok) throw new Error(`AI provider returned HTTP ${r.status}`);
  let d; try { d = await r.json(); } catch { throw new Error('AI provider returned a malformed response'); }
  const t = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
  if (typeof t !== 'string') throw new Error('AI provider response had no text');
  return t;
}

export function makeIo(env) {
  return {
    ai: prompt => callModel(env, [{ role: 'user', content: prompt }]),
    async http({ method, url, body, credential, key }) {
      const bad = checkUrl(url, hostList(env));
      if (bad) throw new Error(bad);
      const headers = { accept: 'application/json, text/plain' };
      if (credential) { const tok = env['CRED_' + credential]; if (!tok) throw new Error(`Credential ${credential} is not configured on the server`); headers.authorization = 'Bearer ' + tok; }
      if (method === 'POST') { headers['content-type'] = 'text/plain'; headers['idempotency-key'] = key; }
      let r;
      try { r = await fetch(url, { method, headers, body: method === 'POST' ? body : undefined, redirect: 'manual', signal: AbortSignal.timeout(8000) }); }
      catch (e) { throw new Error(e.name === 'TimeoutError' ? 'Request timed out' : 'Network error'); }
      if (r.status >= 300 && r.status < 400) throw new Error('Redirects are not followed');
      if (!r.ok) throw new Error(`Remote server returned HTTP ${r.status}`);
      const text = (await r.text()).slice(0, 20000);
      if ((r.headers.get('content-type') || '').includes('json')) { try { return { status: r.status, body: JSON.parse(text) }; } catch { throw new Error('Malformed JSON response'); } }
      return { status: r.status, body: text };
    },
  };
}

const readJson = async req => { const t = await req.text(); if (t.length > MAX_BODY) throw new E(413, 'Request is too large'); try { return JSON.parse(t || '{}'); } catch { throw new E(400, 'Invalid JSON'); } };
const shapeOk = d => d && typeof d === 'object' && typeof d.name === 'string' && Array.isArray(d.steps) && d.steps.length <= 20;
const getJ = async (env, k) => { const v = await kv(env).get(k); return v ? JSON.parse(v) : null; };

async function saveRun(env, run) {
  await kv(env).put('run:' + run.id, JSON.stringify(run), { expirationTtl: 60 * 60 * 24 * 90 });
  await kv(env).put(run.idx, '1', { metadata: { id: run.id, status: run.status, started: run.started, version: run.version }, expirationTtl: 60 * 60 * 24 * 90 });
}
async function execRun(env, run) {
  await runWorkflow(run, run.def, makeIo(env), { deadline: Date.now() + 25000 });
  if (['success', 'failed'].includes(run.status)) run.finished = new Date().toISOString();
  await saveRun(env, run);
  return run;
}
const DRAFT_PROMPT = `Convert the user's task into ONE JSON object and output only JSON (no markdown). Format: {"schema":1,"name":string,"steps":[{"id":"s1","name":string,"type":T,"needs":[earlier ids],"when":{"step":"conditionId","branch":true|false}(optional),"config":{...}}]}.
Types and config: manual_input {fields:[{name,type:"string"|"number",required:boolean}]}; template {template}; condition {left,op,right} with op in exists,not_exists,equals,not_equals,contains,gt,gte,lt,lte; http_request {url,method:"GET"|"POST",body,credential}; ai_call {prompt}; output {template}.
Templates reference values as {{input.field}} or {{steps.<id>.output.text}} (http: output.body, condition: output.result). Use ids matching ^[a-z][a-z0-9_]{0,23}$, at most 10 steps, at least one output step, and never include secrets or tokens.`;

async function api(req, env, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/status') return json({ storage: !!env.STUDIO, ai: !!(env.OPENROUTER_API_KEY && env.OPENROUTER_MODEL), model: env.OPENROUTER_MODEL || null, scheduler: false, hosts: hostList(env), locked: !!env.STUDIO_TOKEN });
  if (env.STUDIO_TOKEN && req.headers.get('x-studio-token') !== env.STUDIO_TOKEN) throw new E(401, 'Access code required.');
  const ip = req.headers.get('cf-connecting-ip') || 'local', now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (m !== 'GET') { if (arr.length >= 60) throw new E(429, 'Too many requests. Wait a minute.'); arr.push(now); hits.set(ip, arr); }
  let a;
  if (p === '/api/workflows' && m === 'GET') {
    const l = await kv(env).list({ prefix: 'wf:', limit: 100 });
    return json({ workflows: (await Promise.all(l.keys.map(k => getJ(env, k.name)))).filter(Boolean).map(({ id, name, status, version, updated }) => ({ id, name, status, version, updated })) });
  }
  if (p === '/api/workflows' && m === 'POST') {
    const b = await readJson(req);
    if (!shapeOk(b.def)) throw new E(400, 'Invalid workflow.');
    if (b.import) { const er = validateWorkflow(b.def); if (er.length) throw new E(422, 'Import rejected: ' + er.slice(0, 5).join('; ')); }
    const wf = { id: crypto.randomUUID(), name: b.def.name.slice(0, 80), status: 'draft', version: 1, def: b.def, updated: new Date().toISOString() };
    await kv(env).put('wf:' + wf.id, JSON.stringify(wf)); await kv(env).put(`wfv:${wf.id}:1`, JSON.stringify(wf.def));
    return json(wf, 201);
  }
  if (p === '/api/draft' && m === 'POST') {
    const b = await readJson(req);
    if (typeof b.description !== 'string' || b.description.length < 5 || b.description.length > 1500) throw new E(400, 'Describe the task in 5-1500 characters.');
    let t; try { t = await callModel(env, [{ role: 'system', content: DRAFT_PROMPT }, { role: 'user', content: b.description }]); } catch (e) { throw e instanceof E ? e : new E(502, e.message); }
    let def; try { def = JSON.parse(t.replace(/^```(?:json)?|```$/g, '').trim()); } catch { throw new E(422, 'The AI did not return valid JSON. Nothing was created.'); }
    const er = validateWorkflow(def);
    if (er.length) throw new E(422, 'The AI proposal failed validation and was discarded: ' + er.slice(0, 4).join('; '));
    return json({ def });
  }
  if ((a = p.match(/^\/api\/workflows\/([\w-]{36})$/))) {
    const wf = await getJ(env, 'wf:' + a[1]); if (!wf) throw new E(404, 'Workflow not found');
    if (m === 'GET') return json(wf);
    if (m === 'DELETE') { await kv(env).delete('wf:' + wf.id); return json({ deleted: true }); }
    if (m === 'PUT') {
      const b = await readJson(req); if (!shapeOk(b.def)) throw new E(400, 'Invalid workflow.');
      if (b.status === 'active') { const er = validateWorkflow(b.def); if (er.length) throw new E(422, 'Cannot activate: ' + er.slice(0, 5).join('; ')); }
      wf.version += 1; wf.def = b.def; wf.name = b.def.name.slice(0, 80); wf.status = b.status === 'active' ? 'active' : 'draft'; wf.updated = new Date().toISOString();
      await kv(env).put('wf:' + wf.id, JSON.stringify(wf)); await kv(env).put(`wfv:${wf.id}:${wf.version}`, JSON.stringify(wf.def));
      return json(wf);
    }
  }
  if ((a = p.match(/^\/api\/workflows\/([\w-]{36})\/runs$/))) {
    if (m === 'GET') { const l = await kv(env).list({ prefix: `ri:${a[1]}:`, limit: 30 }); return json({ runs: l.keys.map(k => k.metadata).filter(Boolean) }); }
    if (m === 'POST') {
      const wf = await getJ(env, 'wf:' + a[1]); if (!wf) throw new E(404, 'Workflow not found');
      if (wf.status !== 'active' || validateWorkflow(wf.def).length) throw new E(409, 'Only validated, activated workflows can run.');
      const b = await readJson(req), input = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : {};
      if (JSON.stringify(input).length > 10000) throw new E(413, 'Input is too large');
      const id = crypto.randomUUID(), started = new Date().toISOString();
      return json(await execRun(env, { id, wfId: wf.id, version: wf.version, def: wf.def, input, status: 'pending', steps: {}, approved: [], started, idx: `ri:${wf.id}:${String(9e15 - Date.now())}:${id}` }));
    }
  }
  if ((a = p.match(/^\/api\/runs\/([\w-]{36})(?:\/(approve|cancel|retry))?$/))) {
    const run = await getJ(env, 'run:' + a[1]); if (!run) throw new E(404, 'Run not found');
    if (!a[2] && m === 'GET') return json(run);
    if (m !== 'POST') throw new E(405, 'Method not allowed');
    const b = await readJson(req);
    if (a[2] === 'approve') {
      if (run.status !== 'waiting_approval' || run.waiting !== b.stepId) throw new E(409, 'This run is not waiting for that approval.');
      run.approved.push(b.stepId); run.steps[b.stepId] = { status: 'pending' }; return json(await execRun(env, run));
    }
    if (a[2] === 'cancel') {
      if (run.status !== 'waiting_approval') throw new E(409, 'Only runs waiting for approval can be cancelled.');
      run.status = 'cancelled'; run.finished = new Date().toISOString(); await saveRun(env, run); return json(run);
    }
    if (a[2] === 'retry') {
      if (run.status !== 'failed') throw new E(409, 'Only failed runs can be retried.');
      try { resetFailed(run, run.def, b.stepId); } catch (e) { throw new E(409, e.message); }
      return json(await execRun(env, run));
    }
  }
  throw new E(404, 'Not found');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'Cross-origin requests are not allowed.' }, 403);
    try { return await api(req, env, url); }
    catch (e) { if (!(e instanceof E)) console.log('server error', e.message); return json({ error: e instanceof E ? e.message : 'Unexpected server error.' }, e instanceof E ? e.status : 500); }
  },
};
