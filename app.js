import { validateWorkflow, OPS, needsApproval } from './engine.js';
const $ = s => document.querySelector(s);
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const LABEL = { manual_input: 'Manual input', template: 'Text template', condition: 'Condition', http_request: 'HTTP request', ai_call: 'AI model call', output: 'Output / report' };
const NEW = {
  manual_input: () => ({ fields: [{ name: 'name', type: 'string', required: true }] }),
  template: () => ({ template: 'Hello {{input.name}}' }),
  condition: () => ({ left: '{{input.name}}', op: 'exists', right: '' }),
  http_request: () => ({ url: 'https://', method: 'GET', body: '', credential: '' }),
  ai_call: () => ({ prompt: 'Summarise: {{input.name}}' }),
  output: () => ({ template: '' }),
};
let S = { status: {}, list: [], wf: null, sel: -1, runs: [], run: null, token: '' };

async function api(path, o = {}) {
  const r = await fetch('/api' + path, { method: o.method || 'GET', headers: { 'content-type': 'application/json', ...(S.token ? { 'x-studio-token': S.token } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined });
  let d = null; try { d = await r.json(); } catch {}
  if (r.status === 401) $('#unlock').hidden = false;
  if (!r.ok) throw new Error((d && d.error) || `Request failed (HTTP ${r.status})`);
  return d;
}
const say = (m, ok) => { const b = $('#banner'); b.hidden = !m; b.textContent = m || ''; b.style.background = ok ? 'var(--ok)' : ''; if (m && ok) setTimeout(() => say(''), 3000); };
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { say(e.message); } };
const blank = () => ({ id: null, status: 'draft', version: 0, dirty: true, def: { schema: 1, name: 'Untitled workflow', steps: [] } });

function renderList() {
  const ul = $('#wfs'); ul.replaceChildren();
  if (!S.status.storage) ul.append(el('li', 'note', 'Storage is not configured. Workflows cannot be saved or listed until a KV namespace named STUDIO is bound.'));
  else if (!S.list.length) ul.append(el('li', 'note', 'No saved workflows yet. Press New or Draft with AI.'));
  S.list.forEach(w => { const li = el('li'), b = el('button', '', `${w.name} (${w.status}, v${w.version})`); if (S.wf && S.wf.id === w.id) b.setAttribute('aria-current', 'true'); b.onclick = guard(async () => { S.wf = { ...(await api('/workflows/' + w.id)), dirty: false }; S.sel = -1; S.run = null; await loadRuns(); renderAll(); setView('edit'); }); li.append(b); ul.append(li); });
}
function renderPalette() {
  const p = $('#palette'); p.replaceChildren();
  Object.keys(LABEL).forEach(t => { const b = el('button', '', '+ ' + LABEL[t]); b.onclick = () => { if (!S.wf) S.wf = blank(); const st = S.wf.def.steps; if (st.length >= 20) return say('A workflow can have at most 20 steps.'); let n = st.length + 1; while (st.some(s => s.id === 's' + n)) n++; st.push({ id: 's' + n, name: LABEL[t], type: t, config: NEW[t](), needs: st.length ? [st[st.length - 1].id] : [] }); S.sel = st.length - 1; S.wf.dirty = true; renderAll(); setView('insp'); }; p.append(b); });
}
function renderFlow() {
  const fl = $('#flow'), er = $('#errors'); fl.replaceChildren(); er.replaceChildren();
  const has = !!S.wf; for (const id of ['save', 'activate', 'run', 'dup', 'export', 'del', 'wname']) $('#' + id).disabled = !has;
  if (!has) { fl.append(el('li', 'note', 'Open a workflow or press New. Add steps from the palette.')); $('#meta').textContent = ''; $('#wname').value = ''; return; }
  $('#wname').value = S.wf.def.name;
  $('#meta').textContent = `${S.wf.id ? `v${S.wf.version}` : 'unsaved'} · ${S.wf.status}${S.wf.dirty ? ' · unsaved changes' : ''}. Editing a workflow returns it to draft; activate it again after review.`;
  const errs = validateWorkflow(S.wf.def); errs.forEach(e => er.append(el('li', '', e)));
  $('#activate').disabled = errs.length > 0 || !S.wf.dirty && S.wf.status === 'active';
  $('#run').disabled = S.wf.status !== 'active' || S.wf.dirty;
  if (!S.wf.def.steps.length) fl.append(el('li', 'note', 'No steps yet. Add one from the palette.'));
  S.wf.def.steps.forEach((s, i) => {
    const li = el('li'), b = el('button', `node t-${s.type}`); if (i === S.sel) b.setAttribute('aria-current', 'true');
    b.append(el('b', '', `${i + 1}. ${s.name}`), el('small', '', `${LABEL[s.type] || s.type} · id ${s.id}`), el('br'));
    (s.needs || []).forEach(n => b.append(el('span', 'badge', 'after ' + n)));
    if (s.when) b.append(el('span', 'badge', `if ${s.when.step} = ${s.when.branch}`));
    if (s.type === 'http_request' || s.type === 'ai_call' || s.approval) { if (s.type === 'http_request' && s.config.method === 'POST' || s.approval) b.append(el('span', 'badge w', 'needs approval')); }
    b.onclick = () => { S.sel = i; renderFlow(); renderInsp(); setView('insp'); }; li.append(b); fl.append(li);
  });
}
function fld(parent, label, val, on, o = {}) {
  const d = el('div', 'field'), id = 'f' + Math.random().toString(36).slice(2, 8); d.append(Object.assign(el('label', '', label), { htmlFor: id }));
  const i = o.options ? el('select') : o.multi ? el('textarea') : el('input');
  i.id = id;
  if (o.options) o.options.forEach(([v, t]) => { const op = el('option', '', t); op.value = v; i.append(op); });
  i.value = val ?? ''; i.oninput = i.onchange = () => { on(i.value); S.wf.dirty = true; renderFlow(); };
  d.append(i); parent.append(d); return i;
}
function renderInsp() {
  const box = $('#insp'); box.replaceChildren();
  const s = S.wf && S.wf.def.steps[S.sel]; if (!s) { box.append(el('p', 'note', 'Select a step to configure it.')); return; }
  const c = s.config, st = S.wf.def.steps, idx = S.sel, dirty = () => { S.wf.dirty = true; renderFlow(); };
  fld(box, 'Step name', s.name, v => (s.name = v));
  box.append(el('p', 'note', `Type: ${LABEL[s.type]} · id: ${s.id}. Reference values as {{input.field}} or {{steps.${s.id}.output…}}.`));
  if (s.type === 'manual_input') {
    c.fields.forEach((f, i) => { const r = el('div', 'row'); const n = el('input'); n.value = f.name; n.setAttribute('aria-label', 'Field name'); n.oninput = () => { f.name = n.value; dirty(); };
      const t = el('select'); ['string', 'number'].forEach(x => { const o = el('option', '', x); o.value = x; t.append(o); }); t.value = f.type; t.setAttribute('aria-label', 'Field type'); t.onchange = () => { f.type = t.value; dirty(); };
      const q = el('input'); q.type = 'checkbox'; q.checked = f.required; q.setAttribute('aria-label', 'Required'); q.onchange = () => { f.required = q.checked; dirty(); };
      const x = el('button', '', '×'); x.setAttribute('aria-label', 'Remove field'); x.onclick = () => { c.fields.splice(i, 1); dirty(); renderInsp(); }; r.append(n, t, el('span', 'note', 'required'), q, x); box.append(r); });
    const a = el('button', '', 'Add field'); a.onclick = () => { if (c.fields.length < 10) { c.fields.push({ name: 'field' + (c.fields.length + 1), type: 'string', required: false }); dirty(); renderInsp(); } }; box.append(a);
  }
  if (s.type === 'template' || s.type === 'output') fld(box, 'Template', c.template, v => (c.template = v), { multi: true });
  if (s.type === 'condition') {
    fld(box, 'Left value', c.left, v => (c.left = v));
    fld(box, 'Operator', c.op, v => { c.op = v; renderInsp(); }, { options: OPS.map(o => [o, o]) });
    if (!['exists', 'not_exists'].includes(c.op)) fld(box, 'Right value', c.right, v => (c.right = v));
    box.append(el('p', 'note', 'Missing values fail the step, except for exists / not_exists. Numeric operators fail on non-numbers.'));
  }
  if (s.type === 'http_request') {
    fld(box, 'URL (host must be on the server allowlist)', c.url, v => (c.url = v));
    fld(box, 'Method', c.method, v => { c.method = v; renderInsp(); }, { options: [['GET', 'GET'], ['POST', 'POST (always needs approval)']] });
    if (c.method === 'POST') fld(box, 'Body (text)', c.body, v => (c.body = v), { multi: true });
    fld(box, 'Credential name (server secret CRED_<NAME>; never paste a token)', c.credential, v => (c.credential = v.toUpperCase()));
  }
  if (s.type === 'ai_call') fld(box, 'Prompt', c.prompt, v => (c.prompt = v), { multi: true });
  if (idx > 0) {
    const d = el('div', 'field'); d.append(el('label', '', 'Runs after'));
    st.slice(0, idx).forEach(p => { const l = el('label', 'row'); const k = el('input'); k.type = 'checkbox'; k.checked = (s.needs || []).includes(p.id); k.onchange = () => { s.needs = k.checked ? [...(s.needs || []), p.id] : (s.needs || []).filter(x => x !== p.id); if (!k.checked && s.when && s.when.step === p.id) delete s.when; dirty(); }; l.append(k, document.createTextNode(`${p.name} (${p.id})`)); d.append(l); }); box.append(d);
    const conds = st.slice(0, idx).filter(p => p.type === 'condition');
    if (conds.length) { const w = s.when || { step: '', branch: true }; const sel = fld(box, 'Only run when condition…', w.step, v => { if (v) s.when = { step: v, branch: s.when ? s.when.branch : true }; else delete s.when; }, { options: [['', '(always)'], ...conds.map(p => [p.id, p.name])] });
      if (s.when) fld(box, 'is', String(s.when.branch), v => (s.when.branch = v === 'true'), { options: [['true', 'true'], ['false', 'false']] }); }
  }
  if (s.type !== 'http_request' || s.config.method !== 'POST') { const l = el('label', 'row'), k = el('input'); k.type = 'checkbox'; k.checked = !!s.approval; k.onchange = () => { s.approval = k.checked; dirty(); }; l.append(k, document.createTextNode('Require approval before this step runs')); box.append(l); }
  const r = el('div', 'row'); const mv = (d) => { const j = idx + d; if (j < 0 || j >= st.length) return; [st[idx], st[j]] = [st[j], st[idx]]; S.sel = j; dirty(); renderInsp(); };
  const up = el('button', '', 'Move up'), dn = el('button', '', 'Move down'), rm = el('button', 'danger', 'Delete step'); up.onclick = () => mv(-1); dn.onclick = () => mv(1);
  rm.onclick = () => { const id = s.id; st.splice(idx, 1); st.forEach(x => { x.needs = (x.needs || []).filter(n => n !== id); if (x.when && x.when.step === id) delete x.when; }); S.sel = -1; S.wf.dirty = true; renderAll(); };
  r.append(up, dn, rm); box.append(r);
}
function renderRun() {
  const v = $('#runview'); v.replaceChildren(); const r = S.run; if (!r) return;
  v.append(el('h2', '', `Run ${r.id.slice(0, 8)} · v${r.version}`)); const h = el('p'); h.append(el('span', `st ${r.status}`, r.status), document.createTextNode(` started ${r.started}`)); v.append(h);
  r.def.steps.forEach(s => { const x = r.steps[s.id]; if (!x) return; const c = el('div', 'card' + (x.status === 'waiting_approval' ? ' warn' : ''));
    c.append(el('b', '', s.name + ' '), el('span', `st ${x.status}`, x.status)); if (x.ms != null) c.append(el('small', '', ` ${x.ms}ms`));
    if (x.error) c.append(el('pre', '', 'Error: ' + x.error)); if (x.output) c.append(el('pre', '', JSON.stringify(x.output).slice(0, 500)));
    if (x.status === 'waiting_approval') { c.append(el('pre', '', 'Exact action:\n' + x.preview)); const a = el('button', 'primary', 'Approve and run'), n = el('button', '', 'Cancel run'); a.onclick = guard(async () => { S.run = await api(`/runs/${r.id}/approve`, { method: 'POST', body: { stepId: s.id } }); await loadRuns(); renderRun(); }); n.onclick = guard(async () => { S.run = await api(`/runs/${r.id}/cancel`, { method: 'POST', body: {} }); await loadRuns(); renderRun(); }); c.append(a, n); }
    if (x.status === 'failed') { const b = el('button', '', 'Retry step'); if (needsApproval(s) && s.type === 'http_request' && s.config.method === 'POST') { b.disabled = true; c.append(el('p', 'note', 'POST steps are not retried automatically: the remote system may already have acted.')); } b.onclick = guard(async () => { S.run = await api(`/runs/${r.id}/retry`, { method: 'POST', body: { stepId: s.id } }); await loadRuns(); renderRun(); }); c.append(b); }
    v.append(c); });
  if (r.result != null) v.append(el('div', 'card', 'Result: ' + r.result));
}
function renderRuns() { const ul = $('#runs'); ul.replaceChildren(); if (!S.runs.length) ul.append(el('li', 'note', S.wf && S.wf.id ? 'No runs yet.' : 'Save and activate a workflow to run it.')); S.runs.forEach(r => { const li = el('li'), b = el('button', '', `${r.started.replace('T', ' ').slice(0, 19)} · v${r.version} · ${r.status}`); b.onclick = guard(async () => { S.run = await api('/runs/' + r.id); renderRun(); }); li.append(b); ul.append(li); }); }
const renderAll = () => { renderList(); renderFlow(); renderInsp(); renderRuns(); renderRun(); };
const loadList = async () => { if (S.status.storage) S.list = (await api('/workflows')).workflows; };
const loadRuns = async () => { S.runs = S.wf && S.wf.id ? (await api(`/workflows/${S.wf.id}/runs`)).runs : []; };
function setView(v) { document.body.dataset.view = v; document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-current', String(b.dataset.tab === v))); }

function ask(title, body, okLabel = 'OK') { return new Promise(res => { $('#dlgtitle').textContent = title; $('#dlgbody').replaceChildren(body); $('#dlgok').textContent = okLabel; const d = $('#dlg'); d.onclose = () => res(d.returnValue === 'ok'); d.showModal(); }); }

async function persist(status) {
  const wf = S.wf, body = { def: wf.def, status };
  S.wf = { ...(wf.id ? await api('/workflows/' + wf.id, { method: 'PUT', body }) : await api('/workflows', { method: 'POST', body })), dirty: false };
  if (!wf.id && status === 'active') S.wf = { ...(await api('/workflows/' + S.wf.id, { method: 'PUT', body })), dirty: false };
  await loadList(); await loadRuns(); renderAll();
}
$('#new').onclick = () => { S.wf = blank(); S.sel = -1; S.run = null; S.runs = []; renderAll(); setView('edit'); };
$('#wname').oninput = e => { if (S.wf) { S.wf.def.name = e.target.value; S.wf.dirty = true; renderFlow(); } };
$('#save').onclick = guard(async () => { await persist('draft'); say('Saved as draft.', true); });
$('#activate').onclick = guard(async () => { if (S.wf.dirty || !S.wf.id) await persist('draft'); await persist('active'); say('Activated. Runs use this exact version.', true); });
$('#del').onclick = guard(async () => { if (!confirm('Delete this workflow? Run history stays until it expires.')) return; if (S.wf.id) await api('/workflows/' + S.wf.id, { method: 'DELETE' }); S.wf = null; S.runs = []; S.run = null; await loadList(); renderAll(); });
$('#dup').onclick = () => { const d = JSON.parse(JSON.stringify(S.wf.def)); d.name = (d.name + ' (copy)').slice(0, 80); S.wf = { ...blank(), def: d }; S.runs = []; S.run = null; renderAll(); };
$('#export').onclick = () => { const a = el('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(S.wf.def, null, 2)], { type: 'application/json' })); a.download = S.wf.def.name.replace(/\W+/g, '-') + '.workflow.json'; a.click(); URL.revokeObjectURL(a.href); };
$('#import').onclick = () => $('#file').click();
$('#file').onchange = guard(async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; if (f.size > 100000) throw new Error('File is too large.'); let d; try { d = JSON.parse(await f.text()); } catch { throw new Error('Import rejected: not valid JSON.'); }
  const er = validateWorkflow(d); if (er.length) throw new Error('Import rejected: ' + er.slice(0, 4).join('; '));
  const wf = await api('/workflows', { method: 'POST', body: { def: d, import: true } }); await loadList(); S.wf = { ...wf, dirty: false }; S.sel = -1; renderAll(); say('Imported as draft. Review it before activating.', true); });
$('#aidraft').onclick = guard(async () => {
  const t = el('textarea'); t.placeholder = 'e.g. Take a customer name and amount; if the amount is over 1000 send it for approval, otherwise write a short confirmation.'; t.maxLength = 1500;
  if (!(await ask('Describe the workflow', t, 'Draft it')) || t.value.trim().length < 5) return;
  say('Drafting with the AI model…'); const { def } = await api('/draft', { method: 'POST', body: { description: t.value } }); say('');
  const ol = el('ol'); def.steps.forEach((s, i) => ol.append(el('li', '', `${i + 1}. ${s.name} (${LABEL[s.type]})${s.needs && s.needs.length ? ' after ' + s.needs.join(', ') : ''}`)));
  const box = el('div'); box.append(el('p', 'note', 'Proposed by the AI and validated against the schema. Load it, then inspect every step before saving or activating.'), ol);
  if (await ask(def.name, box, 'Load as draft')) { S.wf = { ...blank(), def }; S.sel = -1; S.runs = []; S.run = null; renderAll(); setView('edit'); }
});
$('#run').onclick = guard(async () => {
  const wf = S.wf, fields = wf.def.steps.filter(s => s.type === 'manual_input').flatMap(s => s.config.fields), box = el('div'), inputs = {};
  if (!fields.length) box.append(el('p', 'note', 'This workflow takes no input.'));
  fields.forEach(f => { const d = el('div', 'field'); const i = el('input'); i.id = 'run-' + f.name; if (f.type === 'number') i.inputMode = 'decimal'; d.append(Object.assign(el('label', '', `${f.name}${f.required ? ' (required)' : ''}`), { htmlFor: i.id }), i); box.append(d); inputs[f.name] = i; });
  if (!(await ask('Run workflow', box, 'Run'))) return;
  const input = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value]));
  say('Running…'); S.run = await api(`/workflows/${wf.id}/runs`, { method: 'POST', body: { input } }); say(''); await loadRuns(); renderRuns(); renderRun();
});
$('#unlock').onsubmit = guard(async e => { e.preventDefault(); S.token = $('#code').value; $('#code').value = ''; $('#unlock').hidden = true; await init(); });
document.querySelectorAll('.tabs button').forEach(b => (b.onclick = () => setView(b.dataset.tab)));
addEventListener('offline', () => say('Offline: the app shell works, but loading, saving and running workflows need a connection.'));
addEventListener('online', () => say(''));
addEventListener('beforeunload', e => { if (S.wf && S.wf.dirty) e.preventDefault(); });

async function init() {
  try { S.status = await api('/status'); } catch (e) { S.status = {}; say('Server unreachable: ' + e.message); }
  const cs = $('#c-store'), ca = $('#c-ai'); cs.textContent = S.status.storage ? 'storage: connected' : 'storage: not configured'; cs.className = 'chip ' + (S.status.storage ? 'ok' : 'bad');
  ca.textContent = S.status.ai ? `AI: ${S.status.model}` : 'AI: not configured'; ca.className = 'chip ' + (S.status.ai ? 'ok' : 'bad'); $('#aidraft').disabled = !S.status.ai;
  try { await loadList(); } catch (e) { if (!/Access code/.test(e.message)) say(e.message); }
  renderPalette(); renderAll();
}
init();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then(reg => {
  const offer = w => { say('A new version is ready.'); const b = el('button', '', 'Update now'); b.onclick = () => w.postMessage('SKIP_WAITING'); $('#banner').append(b); };
  if (reg.waiting) offer(reg.waiting);
  reg.addEventListener('updatefound', () => reg.installing.addEventListener('statechange', function () { if (this.state === 'installed' && navigator.serviceWorker.controller) offer(this); }));
  navigator.serviceWorker.addEventListener('controllerchange', () => location.reload());
}).catch(() => {});
