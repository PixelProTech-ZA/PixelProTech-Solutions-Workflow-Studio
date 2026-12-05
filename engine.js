// Pure workflow definition validation + deterministic execution engine (no I/O of its own).
export const TYPES = ['manual_input', 'template', 'condition', 'http_request', 'ai_call', 'output'];
export const OPS = ['exists', 'not_exists', 'equals', 'not_equals', 'contains', 'gt', 'gte', 'lt', 'lte'];
const ID = /^[a-z][a-z0-9_]{0,23}$/, CRED = /^[A-Z][A-Z0-9_]{0,30}$/, BAD_KEYS = ['__proto__', 'constructor', 'prototype'];

export function validateWorkflow(wf) {
  const e = [];
  if (!wf || typeof wf !== 'object') return ['Workflow must be an object'];
  if (wf.schema !== 1) e.push('schema must be 1');
  if (typeof wf.name !== 'string' || !wf.name.trim() || wf.name.length > 80) e.push('name is required (max 80 characters)');
  if (!Array.isArray(wf.steps) || !wf.steps.length || wf.steps.length > 20) return [...e, 'steps must contain 1 to 20 items'];
  const seen = new Map();
  wf.steps.forEach((s, i) => {
    const p = `Step ${i + 1}`;
    if (!s || typeof s !== 'object') return e.push(`${p}: invalid`);
    if (!ID.test(s.id || '')) e.push(`${p}: id must be lowercase letters, digits or _ (start with a letter)`);
    else if (seen.has(s.id)) e.push(`${p}: duplicate id "${s.id}"`);
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 60) e.push(`${p}: name is required (max 60)`);
    if (!TYPES.includes(s.type)) return e.push(`${p}: unknown type "${s.type}"`);
    for (const n of s.needs || []) if (!seen.has(n)) e.push(`${p}: depends on "${n}", which must be an earlier step`);
    if (s.when) {
      if (!seen.has(s.when.step) || seen.get(s.when.step) !== 'condition' || typeof s.when.branch !== 'boolean') e.push(`${p}: "when" must reference an earlier condition step and a true/false branch`);
    }
    const c = s.config || {}, str = (k, max, req = true) => { if (typeof c[k] !== 'string' || (req && !c[k].trim()) || c[k].length > max) e.push(`${p}: ${k} is required text (max ${max})`); };
    if (s.type === 'manual_input') {
      if (!Array.isArray(c.fields) || c.fields.length > 10) e.push(`${p}: fields must be a list of up to 10`);
      else c.fields.forEach(f => { if (!f || !ID.test(f.name || '') || !['string', 'number'].includes(f.type)) e.push(`${p}: each field needs a valid name and type string|number`); });
    } else if (s.type === 'template' || s.type === 'output') str('template', 2000);
    else if (s.type === 'condition') {
      str('left', 500); if (!OPS.includes(c.op)) e.push(`${p}: op must be one of ${OPS.join(', ')}`);
      else if (!['exists', 'not_exists'].includes(c.op)) str('right', 500);
    } else if (s.type === 'http_request') {
      str('url', 500); if (!['GET', 'POST'].includes(c.method)) e.push(`${p}: method must be GET or POST`);
      if (c.body != null && (typeof c.body !== 'string' || c.body.length > 5000)) e.push(`${p}: body must be text (max 5000)`);
      if (c.credential && !CRED.test(c.credential)) e.push(`${p}: credential must be an uppercase secret name, never a token`);
    } else if (s.type === 'ai_call') str('prompt', 2000);
    seen.set(s.id, s.type);
  });
  if (!wf.steps.some(s => s && s.type === 'output')) e.push('Add at least one output step');
  return e;
}

const get = (o, path) => path.split('.').reduce((a, k) => (a == null || BAD_KEYS.includes(k) ? undefined : a[k]), o);
export function resolve(t, ctx) {
  const missing = [];
  const text = String(t).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
    const v = get(ctx, p);
    if (v === undefined || v === null) { missing.push(p); return ''; }
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
  return { text, missing };
}

// Operators: exists / not_exists tolerate missing values. All others FAIL the step when a value is missing,
// and the numeric operators (gt, gte, lt, lte) FAIL when either side is not a number.
export function evalCondition(c, ctx) {
  const l = resolve(c.left, ctx), miss = l.missing.length > 0;
  if (c.op === 'exists') return !miss && l.text !== '';
  if (c.op === 'not_exists') return miss || l.text === '';
  const r = resolve(c.right || '', ctx);
  if (miss || r.missing.length) throw new Error(`Missing value: ${[...l.missing, ...r.missing][0]}`);
  switch (c.op) {
    case 'equals': return l.text === r.text;
    case 'not_equals': return l.text !== r.text;
    case 'contains': return l.text.includes(r.text);
    default: {
      const a = Number(l.text), b = Number(r.text);
      if (l.text.trim() === '' || r.text.trim() === '' || !Number.isFinite(a) || !Number.isFinite(b)) throw new Error('Invalid number in comparison');
      return c.op === 'gt' ? a > b : c.op === 'gte' ? a >= b : c.op === 'lt' ? a < b : a <= b;
    }
  }
}

export const redact = s => String(s).replace(/(sk-[\w-]{8,}|Bearer\s+[\w.~+/=-]{8,}|"?(password|token|secret|api[_-]?key)"?\s*[:=]\s*"?[^\s",}]+)/gi, '[redacted]');
const clip = o => { const s = JSON.stringify(o) ?? 'null'; return s.length > 4000 ? { truncated: true, text: redact(s.slice(0, 4000)) } : JSON.parse(redact(s)); };
export const needsApproval = s => s.approval === true || (s.type === 'http_request' && s.config.method === 'POST');

// Blocks non-https, credentials in URL, IP literals/localhost, and any host not on the server allowlist.
export function checkUrl(raw, allowed) {
  let u; try { u = new URL(raw); } catch { return 'Invalid URL'; }
  if (u.protocol !== 'https:') return 'Only https URLs are allowed';
  if (u.username || u.password) return 'Credentials in URLs are not allowed';
  const h = u.hostname.toLowerCase();
  if (/^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost') return 'IP literals and localhost are blocked';
  if (!allowed.includes(h)) return 'Host is not on the server allowlist';
  return null;
}

const ctxOf = run => ({ input: run.input, steps: Object.fromEntries(Object.entries(run.steps).filter(([, v]) => v.status === 'success').map(([k, v]) => [k, { output: v.output }])) });
const need = (r, what) => { if (r.missing.length) throw new Error(`Missing values in ${what}: ${r.missing.join(', ')}`); return r.text; };

function preview(s, ctx) {
  const c = s.config;
  if (s.type === 'http_request') return `${c.method} ${resolve(c.url, ctx).text}${c.credential ? ` (credential ${c.credential})` : ''}${c.body ? `\nBody: ${redact(resolve(c.body, ctx).text)}` : ''}`;
  if (s.type === 'ai_call') return `Send to AI model: ${resolve(c.prompt, ctx).text}`;
  return `Run step "${s.name}"`;
}

async function exec(s, run, ctx, io) {
  const c = s.config || {};
  switch (s.type) {
    case 'manual_input': {
      const v = {};
      for (const f of c.fields) {
        const raw = run.input[f.name];
        if (raw === undefined || raw === null || raw === '') { if (f.required) throw new Error(`Required input missing: ${f.name}`); continue; }
        if (f.type === 'number') { const n = Number(raw); if (!Number.isFinite(n)) throw new Error(`Input ${f.name} must be a number`); v[f.name] = n; } else v[f.name] = String(raw);
      }
      return { values: v };
    }
    case 'template': case 'output': return { text: need(resolve(c.template, ctx), 'template') };
    case 'condition': return { result: evalCondition(c, ctx) };
    case 'http_request': return await io.http({ method: c.method, url: need(resolve(c.url, ctx), 'url'), body: c.body ? need(resolve(c.body, ctx), 'body') : undefined, credential: c.credential || undefined, key: `${run.id}-${s.id}` });
    case 'ai_call': return { text: await io.ai(need(resolve(c.prompt, ctx), 'prompt')) };
  }
}

export async function runWorkflow(run, wf, io, opts = {}) {
  const now = opts.now || Date.now;
  run.status = 'running'; run.waiting = null;
  for (const s of wf.steps) {
    const st = (run.steps[s.id] ||= { status: 'pending' });
    if (st.status === 'success' || st.status === 'skipped') continue;
    if (st.status === 'failed') { run.status = 'failed'; return run; }
    const w = s.when && run.steps[s.when.step];
    const skip = (s.needs || []).some(n => run.steps[n]?.status !== 'success') || (w && !(w.status === 'success' && w.output.result === s.when.branch));
    if (skip) { st.status = 'skipped'; continue; }
    const ctx = ctxOf(run);
    if (needsApproval(s) && !run.approved.includes(s.id)) {
      st.status = 'waiting_approval'; st.preview = clipText(preview(s, ctx)); run.status = 'waiting_approval'; run.waiting = s.id; return run;
    }
    const t0 = now(); st.startedAt = new Date(t0).toISOString(); st.status = 'running';
    try {
      if (opts.deadline && t0 > opts.deadline) throw new Error('Run exceeded the time limit');
      st.output = clip(await exec(s, run, ctx, io)); st.status = 'success'; delete st.error; delete st.preview;
    } catch (e) { st.status = 'failed'; st.error = redact(e.message).slice(0, 300); }
    st.ms = now() - t0;
    if (st.status === 'failed') { run.status = 'failed'; return run; }
  }
  const outs = wf.steps.filter(s => s.type === 'output' && run.steps[s.id].status === 'success');
  run.result = outs.length ? run.steps[outs[outs.length - 1].id].output.text : null;
  run.status = 'success';
  return run;
}
const clipText = s => redact(s).slice(0, 1500);

// Retry a failed step. Failed POST requests are never retried: the remote side may already have acted.
export function resetFailed(run, wf, stepId) {
  const s = wf.steps.find(x => x.id === stepId), st = run.steps[stepId];
  if (!s || !st || st.status !== 'failed') throw new Error('That step has not failed.');
  if (s.type === 'http_request' && s.config.method === 'POST') throw new Error('Not retried: a failed POST may already have taken effect. Start a new run after checking the remote system.');
  run.steps[stepId] = { status: 'pending' }; run.status = 'running';
}
