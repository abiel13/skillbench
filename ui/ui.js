const main = document.querySelector('#main');
const token = document.querySelector('meta[name="skillbench-token"]').content;
let view = 'new', selectedRun = null, selectedArm = 'baseline', selectedCheck = null, selectedPair = 1;
let mode = 'simulated', skill = 'bundled', skillPath = '', readiness = null, busy = false, notice = '';
let model = '';
let lastSnapshot = '', launching = false, followProgress = false, preview = null;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child instanceof Node ? child : String(child));
  return node;
}
const button = (text, fn, cls = 'secondary', disabled = false) => el('button', { class: cls, onclick: fn, disabled }, text);
const p = text => el('p', {}, text);
const badge = sim => el('span', { class: 'badge ' + (sim ? 'sim' : 'live') }, sim ? 'SIMULATED' : 'LIVE');
const panel = (...children) => el('section', { class: 'panel' }, ...children);
const checkDescriptions = {
  zero: 'Setting quantity to zero preserves the line and updates the total.',
  positive: 'A positive integer updates quantity and total.',
  invalid: 'Negative and fractional quantities leave state and total unchanged.',
  neighbors: 'Updating one line preserves the other line’s identity, quantity and price.'
};
async function api(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: {
    'content-type': 'application/json', 'x-skillbench-token': token }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  return result;
}
function nav() {
  for (const [id, selected] of [['#new-nav', view === 'new'], ['#history-nav', view === 'history' || view === 'run']]) {
    const item = document.querySelector(id);
    item.className = selected ? 'selected' : '';
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
}
function show(kind, path, push = true) {
  view = kind; notice = ''; lastSnapshot = '';
  if (push) history.pushState({}, '', path);
  nav();
  if (kind === 'new') renderNew();
  else if (kind === 'history') void historyView();
  else { selectedRun = path.split('/').at(-1); selectedArm = 'baseline'; selectedCheck = null; selectedPair = 1; void refreshRun(); }
}
document.querySelector('#new-nav').onclick = () => show('new', '/');
document.querySelector('#history-nav').onclick = () => show('history', '/?view=history');
function route() {
  if (/^\/runs\/pair-[a-z0-9-]+$/.test(location.pathname)) {
    show('run', location.pathname, false);
    const query = new URLSearchParams(location.search);
    if (query.get('arm') === 'treatment') selectedArm = 'treatment';
    if (query.get('check') === 'zero') selectedCheck = 'zero';
  }
  else if (new URLSearchParams(location.search).get('view') === 'history') show('history', '/?view=history', false);
  else show('new', '/', false);
}
window.addEventListener('popstate', route);
let fieldId = 0;
function field(label, control) {
  if (control.matches('input, select')) {
    control.id = 'field-' + (++fieldId);
    return el('div', {}, el('label', { htmlFor: control.id }, label), control);
  }
  return el('div', {}, el('span', { class: 'field-label' }, label), control);
}
function select(value, options, onChange) {
  return el('select', { onchange: event => onChange(event.target.value) }, options.map(([v, label]) =>
    el('option', { value: v, selected: value === v }, label)));
}
function renderNew() {
  nav();
  const skillInput = el('input', { type: 'text', value: skillPath, placeholder: 'skills/my-skill', oninput: e => { skillPath = e.target.value; readiness = null; } });
  const request = () => ({ mode, skill, path: skillPath, model });
  const doctor = button('Check live readiness', async () => {
    busy = true; notice = ''; renderNew();
    try { readiness = await api('/api/doctor', request()); }
    catch (error) { notice = error.message; readiness = null; }
    finally { busy = false; renderNew(); }
  }, 'secondary', busy || launching);
  const start = button(mode === 'live' ? 'Start live pair' : 'Run simulated pair', async () => {
    if (launching) return;
    if (mode === 'live' && (!readiness?.ready || !window.confirm('Start one live pair? This uses your ChatGPT plan quota for two attempts.'))) return;
    launching = true; notice = ''; renderNew();
    try {
      await api('/api/start', { ...request(), requestId: crypto.randomUUID(), confirmLive: mode === 'live' });
      await followLaunch();
    } catch (error) { notice = error.message; }
    finally { launching = false; if (view === 'new') renderNew(); }
  }, 'primary', busy || launching || (mode === 'live' && !readiness?.ready));
  main.replaceChildren(el('div', { class: 'eyebrow' }, 'EXPERIMENT WORKSPACE'), el('h1', {}, 'New experiment'),
    p('Compare one baseline and one treatment on the same cart task.'),
    panel(el('h2', {}, 'Configure the pair'), el('div', { class: 'fields' },
      field('Benchmark', select('cart-zero', [['cart-zero', 'cart-zero']], () => {})),
      field('Treatment skill', select(skill, [['bundled', 'boundary-testing · bundled'], ['local', 'Local skill directory']], v => { skill = v; readiness = null; preview = null; renderNew(); })),
      field('Execution mode', select(mode, [['simulated', 'Offline simulation'], ['live', 'Live Codex · WSL native']], v => { mode = v; readiness = null; renderNew(); })),
      skill === 'local' ? field('Skill directory inside project', skillInput) : field('Baseline skill', el('div', { class: 'notice' }, 'No additional skill'))),
      el('div', { class: 'notice' }, skill === 'bundled' ? 'Treatment receives boundary-testing. Availability does not establish invocation.' : 'Treatment receives the selected local skill.'),
      button('Inspect selected skill', async () => {
        try { preview = await api('/api/skill', request()); notice = ''; }
        catch (error) { notice = error.message; }
        renderNew();
      }), preview ? el('pre', { class: 'diff', tabindex: 0 }, preview.content) : null),
    panel(el('h2', {}, 'Run plan'), el('div', { class: 'fields' },
      field('Model', mode === 'live' ? el('input', { type: 'text', value: model, placeholder: 'Model ID from your account',
        oninput: event => {
          model = event.target.value.trim(); readiness = null; start.disabled = true;
          document.querySelector('#readiness-result')?.remove();
        } }) : p('Deterministic test adapter')),
      field('Authentication', p(mode === 'live' ? 'ChatGPT plan · WSL native' : 'None')),
      field('Repetitions', p('1 pair')), field('Total agent attempts', p('2 · 300 seconds each'))),
      mode === 'simulated' ? el('div', { class: 'notice warn' }, 'SIMULATED · Scripted edits demonstrate grading. They do not measure Codex.') :
        el('div', {}, doctor, readiness ? el('div', { id: 'readiness-result', class: 'notice ' + (readiness.ready ? '' : 'warn') },
          readiness.ready ? 'Live ready' : 'Live blocked', p('Namespace ' + readiness.namespace + ' · Isolation ' + readiness.isolation + ' · Authentication ' + readiness.authentication),
          ...readiness.blockers.map(p)) : p('Check readiness before starting. Sign in with the official SkillBench login command.')),
      notice ? el('div', { class: 'notice warn' }, notice) : null, el('div', { class: 'actions' }, start,
        button('Open run history', () => show('history', '/?view=history')))));
}
async function followLaunch() {
  for (let i = 0; i < 300; i++) {
    const { active } = await api('/api/runs');
    if (active?.id) { show('run', '/runs/' + active.id); return; }
    if (active?.done) throw new Error('Run could not be created. Check the terminal.');
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('Run is still preparing. Open history to reconnect.');
}
async function historyView() {
  nav(); main.replaceChildren(el('h1', {}, 'Run history'), p('Saved evidence opens without starting a model call.'));
  try {
    const { rows } = await api('/api/runs');
    if (view !== 'history') return;
    const list = el('div', { class: 'history' });
    for (const row of rows) list.append(el('button', { class: 'row', onclick: () => show('run', '/runs/' + row.id) },
      el('div', {}, el('strong', {}, row.name), el('small', { class: 'mono' }, row.id), el('small', {}, row.model + ' · ' + row.status)), badge(row.simulated)));
    main.append(rows.length ? list : panel(p('No saved pairs yet.'), button('New experiment', () => show('new', '/'))));
  } catch (error) { main.append(p(error.message)); }
}
async function refreshRun() {
  if (view !== 'run') return;
  const id = selectedRun;
  try {
    const data = await api('/api/runs/' + id);
    if (view !== 'run' || id !== selectedRun) return;
    const snapshot = JSON.stringify(data);
    followProgress = Boolean(data.progress && !data.progress.done);
    if (snapshot !== lastSnapshot) { lastSnapshot = snapshot; renderRun(data); }
  } catch { if (view === 'run') main.replaceChildren(el('h1', {}, 'Run unavailable'), p('The saved manifest could not be read.'), button('History', () => show('history', '/?view=history'))); }
}
function renderRun(data) {
  nav();
  const liveProgress = data.progress && !data.progress.done;
  const heading = el('div', {}, el('div', { class: 'result-meta' }, badge(data.simulated), el('span', { class: 'badge' }, data.status),
    el('span', { class: 'muted' }, data.model + ' · ' + data.skill + ' · ' + data.repetitions + ' pair'),
    data.simulated ? el('span', { class: 'muted' }, 'Scripted edits · no model calls') : null),
    el('h1', { class: 'result-title' }, 'Cart quantity repair'),
    el('p', { class: 'result-question' }, data.question), el('div', { class: 'mono muted' }, data.id));
  const cards = el('div', { class: 'grid' });
  for (const arm of ['baseline', 'treatment']) {
    const result = data.attempts.find(a => a.arm === arm);
    const phase = liveProgress ? data.progress.arms[arm] || 'waiting' : null;
    cards.append(el('article', { class: 'arm' }, el('h3', {}, arm === 'baseline' ? 'Baseline' : 'Treatment'),
      p(arm === 'baseline' ? 'No additional skill' : 'Skill offered · ' + data.skill),
      el('div', { class: 'metric ' + (result?.score === false ? 'fail' : result?.score === true ? 'pass' : '') },
        result?.score === true ? 'Passed' : result?.score === false ? 'Failed' : phase || 'Unmeasured'),
      p(result ? 'Grader · ' + result.grader : phase || 'No grade yet'),
      result ? p(result.checks.filter(c => c.status === 'passed').length + '/' + result.checks.length + ' checks passed') : null));
  }
  const delta = data.comparison?.differencePercentagePoints;
  const summary = data.comparison ? el('div', { class: 'comparison' }, el('strong', {}, delta == null ? 'No eligible comparison' : delta === 0 ? 'Tie · 0 percentage points' : 'Treatment difference · ' + delta + ' percentage points'),
    p(data.comparison.eligiblePairs + ' eligible · ' + data.comparison.excludedPairs + ' excluded'),
    ...data.comparison.exclusions.flatMap(e => e.reasons.map(p))) : null;
  main.replaceChildren(...[heading, cards, summary,
      liveProgress ? p('Following the current run. Refreshing reconnects without starting another attempt.') : null,
    data.diagnostic ? el('div', { class: 'notice warn' }, data.diagnostic) : null].filter(Boolean));
  if (data.attempts.length) renderEvidence(data);
}
function renderEvidence(data) {
  const pairs = [...new Set(data.attempts.map(a => a.pairId))];
  if (!pairs.includes(selectedPair)) selectedPair = pairs[0];
  const attempts = data.attempts.filter(a => a.pairId === selectedPair);
  if (!attempts.some(a => a.arm === selectedArm)) selectedArm = attempts[0].arm;
  const arm = attempts.find(a => a.arm === selectedArm);
  if (!arm.checks.some(c => c.id === selectedCheck)) selectedCheck = null;
  const check = arm.checks.find(c => c.id === selectedCheck);
  const tabs = el('div', { class: 'actions' }, ['baseline', 'treatment'].map(a => button(a === 'baseline' ? 'Baseline evidence' : 'Treatment evidence',
    () => { selectedArm = a; selectedCheck = null; renderRun(data); }, a === selectedArm ? 'primary' : 'secondary', !attempts.some(x => x.arm === a))));
  const checks = el('div', { class: 'checks' }, arm.checks.map(c => el('button', { class: 'check ' + (c.id === selectedCheck ? 'selected' : ''),
    onclick: () => { selectedCheck = c.id; renderRun(data); } }, c.id, el('span', { class: c.status === 'passed' ? 'pass' : 'fail' }, c.status))));
  function patchView(lines) {
    const diff = el('pre', { class: 'diff', tabindex: 0 });
    for (const line of lines) diff.append(el('span', { class: line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : line.startsWith('@@') ? 'hunk' : '' }, line));
    return diff;
  }
  const lines = (arm.patch || 'No changes recorded.').split('\n');
  let anchor = selectedCheck === 'zero' ? lines.findIndex(line => line.startsWith('+') && /quantity\s*===\s*0|quantity\s*=\s*0/.test(line)) : -1;
  if (selectedCheck === 'zero' && anchor < 0) anchor = lines.findIndex(line => line.startsWith('-') && /splice/.test(line));
  let excerpt = anchor >= 0 ? lines.slice(Math.max(0, anchor - 1), anchor + 3) : lines;
  if (anchor >= 0 && lines[anchor].startsWith('-')) {
    const replacement = lines.findIndex(line => line.startsWith('+') && /items\[index\]\.quantity\s*=/.test(line));
    if (replacement >= 0) excerpt = [...excerpt, '…', ...lines.slice(replacement, replacement + 2)];
  }
  if (anchor < 0 && excerpt[0]?.startsWith('diff --git')) {
    const hunk = excerpt.findIndex(line => line.startsWith('@@'));
    if (hunk >= 0) excerpt = excerpt.slice(hunk);
  }
  const diff = patchView(excerpt);
  main.append(el('div', { class: 'evidence-title' }, el('h2', {}, 'Inspect evidence'), tabs), pairs.length > 1 ? select(String(selectedPair), pairs.map(n => [String(n), 'Pair ' + n]), v => { selectedPair = Number(v); renderRun(data); }) : '', el('div', { class: 'evidence' },
    panel(el('h3', {}, 'Acceptance checks'), check ? el('div', { class: 'check-detail' }, el('strong', {}, check.id + ' · ' + check.status),
      p(checkDescriptions[check.id] || ''),
      ...(check.id === 'zero' && 'linePresent' in check.evidence
        ? [p('Line present · ' + (check.evidence.linePresent ? 'Yes' : 'No')),
          p('Quantity · ' + String(check.evidence.lineQuantity)),
          p('Total · ' + check.evidence.totalBeforeCents + ' → ' + check.evidence.totalAfterCents + ' cents')]
        : [check.message ? p(check.message) : null, ...Object.entries(check.evidence).map(([k,v]) => p(k + ' · ' + String(v)))])) : null, checks,
      !check ? p(arm.checks.length ? 'Select a check to inspect its evidence.' : 'No checks recorded.') : null),
    panel(el('h3', {}, 'Actual patch'), p(arm.changedPaths.join(', ') || 'No changed paths'), diff,
      anchor >= 0 ? el('details', {}, el('summary', {}, 'View full patch'), patchView(lines)) : null,
      arm.patchTruncated ? p('Patch display truncated.') : null,
      el('details', {}, el('summary', {}, 'Execution evidence'), p('Agent · ' + arm.agent + ' · ' + arm.termination),
        p('Skill availability · ' + (arm.skillAvailable ? 'available' : 'unavailable') + ' · invocation ' + arm.invocation),
        el('div', { class: 'mono' }, 'Export tree SHA-256 · ' + (arm.exportHash || 'unavailable')),
        el('div', { class: 'mono' }, 'Export frame SHA-256 · ' + (arm.frameHash || 'unavailable')),
        el('div', { class: 'mono' }, 'Prompt SHA-256 · ' + arm.promptHash),
        p('Source trees · ' + (arm.sourceUnchanged ? 'unchanged' : 'changed')),
        p('Input tokens · ' + (arm.metrics.inputTokens ?? 'unavailable') + ' · Output tokens · ' + (arm.metrics.outputTokens ?? 'unavailable'))))));
}
setInterval(() => { if (view === 'run' && followProgress) void refreshRun(); }, 1500);
route();
