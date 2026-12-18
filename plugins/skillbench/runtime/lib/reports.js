import { stripVTControlCharacters } from 'node:util';
import { compare, metrics } from './comparison.js';
export { compare };
function text(input) {
    return stripVTControlCharacters(input)
        .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
        .trim();
}
function html(input) {
    return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function md(input) {
    return html(text(input)).replace(/([\\`*_[\]{}|~!#])/g, '\\$1');
}
function value(n, suffix = '', signed = false) {
    if (n === null)
        return 'Unavailable';
    return `${signed && n > 0 ? '+' : ''}${Number(n.toFixed(2))}${suffix}`;
}
function rate(n) {
    return n === null ? 'Unavailable' : value(n * 100, '%');
}
function checkCount(a) {
    const checks = a.grader.checks;
    if (a.grader.status === 'not_run')
        return 'Not run';
    const completed = checks.filter(c => c.classification !== 'grader_fault');
    if (!completed.length)
        return a.grader.status === 'fault' ? 'Grader fault' : 'No checks recorded';
    const passed = completed.filter(c => c.classification === 'passed').length;
    return `${passed}/${completed.length} passed${a.grader.status === 'fault' ? ' · grader fault' : ''}`;
}
function evidence(a) {
    const failed = a.grader.checks.flatMap(check => {
        if (check.classification === 'passed')
            return [];
        const result = check.result;
        const reason = check.fault || result?.message || check.classification;
        const codes = [...new Set(result?.failures.map(f => f.failureCode).filter(Boolean))];
        return [`${check.checkId} — ${reason}${codes.length ? ' (' + codes.join(', ') + ')' : ''}`];
    });
    return [a.message, ...failed].join(' ');
}
function skill(a) {
    if (!a.skillAvailable)
        return a.arm === 'baseline' ? 'Excluded' : 'Unavailable';
    return a.skillInvocationEvidence ? 'Available · ' + a.skillInvocationEvidence : 'Available · invocation unknown';
}
function buildTables(e, summary) {
    const n = summary.eligiblePairs;
    const { baseline, treatment, outcomes } = summary;
    const ids = new Set([...baseline.checks, ...treatment.checks].map(c => c.checkId));
    const counts = (arm, id) => {
        const check = arm.checks.find(c => c.checkId === id);
        if (!check)
            return 'Not run';
        return `${check.passed} passed · ${check.failed} failed · ${check.faults} faults`;
    };
    const tables = [
        {
            title: 'Paired outcomes',
            headings: ['Both passed', 'Baseline only', 'Treatment only', 'Neither passed'],
            rows: [[outcomes.both, outcomes.baselineOnly, outcomes.treatmentOnly, outcomes.neither].map(String)],
        },
        {
            title: 'Task success and run health',
            headings: ['Variant', 'Successes / eligible pairs', 'Rate', 'Attempts', 'Timeouts', 'Infrastructure errors'],
            rows: [
                ['Baseline', n ? `${outcomes.both + outcomes.baselineOnly}/${n}` : 'Unavailable',
                    rate(summary.baselineSuccessRate), ...[baseline.attempts, baseline.timeouts, baseline.infrastructureErrors].map(String)],
                ['Treatment', n ? `${outcomes.both + outcomes.treatmentOnly}/${n}` : 'Unavailable',
                    rate(summary.treatmentSuccessRate), ...[treatment.attempts, treatment.timeouts, treatment.infrastructureErrors].map(String)],
            ],
        },
    ];
    if (summary.exclusions.length)
        tables.push({
            title: 'Excluded pairs',
            headings: ['Pair', 'Reason'],
            rows: summary.exclusions.map(row => [String(row.pairId), row.reasons.join(' · ')]),
        });
    if (ids.size)
        tables.push({
            title: 'Acceptance checks across all attempts',
            headings: ['Check', 'Baseline', 'Treatment'],
            rows: [...ids].map(id => [id, counts(baseline, id), counts(treatment, id)]),
        });
    tables.push({
        title: 'Paired measurements',
        headings: ['Metric', 'Pairs', 'Baseline median', 'Treatment median', 'Median paired change'],
        rows: summary.measurements.map(row => [
            metrics[row.metric], String(row.pairs), value(row.baselineMedian),
            value(row.treatmentMedian), value(row.medianPairedDifference, '', true),
        ]),
    });
    if (e.attempts.length)
        tables.push({
            title: 'Execution order',
            headings: ['Order', 'Pair', 'Variant', 'Outcome', 'Checks', 'Agent (ms)', 'Grader (ms)'],
            rows: e.attempts.map(a => [
                String(a.order), String(a.pairId), a.arm, a.status, checkCount(a),
                value(a.metrics.agentWallMs) + (a.status === 'budget_failure' ? ' (timeout)' : ''),
                value(a.metrics.graderWallMs),
            ]),
        });
    return tables;
}
function markdownTable(table) {
    const row = (cells) => '| ' + cells.map(md).join(' | ') + ' |';
    return `## ${table.title}\n\n${[table.headings, table.headings.map(() => '---'), ...table.rows].map(row).join('\n')}`;
}
function htmlTable(table) {
    const cells = (row, tag) => row.map(cell => `<${tag}>${html(text(cell))}</${tag}>`).join('');
    return `<section><h2>${table.title}</h2><div class="scroll"><table>
    <thead><tr>${cells(table.headings, 'th')}</tr></thead>
    <tbody>${table.rows.map(row => '<tr>' + cells(row, 'td') + '</tr>').join('')}</tbody>
  </table></div></section>`;
}
function attemptDetails(a, edit) {
    const title = `Pair ${a.pairId} · ${a.arm} · ${a.status}`;
    const changes = a.changedPaths.length ? a.changedPaths.join(', ') : a.truncated ? 'Unavailable' : 'None';
    const notes = [
        evidence(a),
        `Agent — ${a.agentExecution.status} · ${a.agentExecution.terminationReason} · reported model ${a.reportedModel ?? 'unavailable'}`,
        ...(a.truncated ? ['Capture was truncated. Edit measurements may be unavailable.'] : []),
        `Skill — ${skill(a)}`,
        `Changed paths — ${changes}`,
        `Patch — ${value(edit.diffBytes, ' bytes')} · lines added ${value(edit.linesAdded)} · lines removed ${value(edit.linesRemoved)}`,
        `Tokens — input ${value(a.metrics.inputTokens)} · cached input ${value(a.metrics.cachedInputTokens)} · output ${value(a.metrics.outputTokens)} · tool calls ${value(a.metrics.toolCallCount)}`,
    ];
    // Never turn a URL or traversal sequence from a saved run into a link.
    const directory = a.relativeDirectory;
    const links = /^pairs\/[0-9]+\/(baseline|treatment)$/.test(directory)
        ? ['checks.json', 'changes.patch', 'trace.jsonl', 'stderr.log', 'result.json'] : [];
    return {
        markdown: [
            '### ' + md(title),
            notes.map(line => '- ' + md(line)).join('\n'),
            links.map(file => `[${file}](${directory}/${file})`).join(' · '),
        ].join('\n\n'),
        html: `<article><h3>${html(text(title))}</h3>
      ${notes.map(line => '<p>' + html(text(line)) + '</p>').join('')}
      <nav>${links.map(file => `<a href="${directory}/${file}">${file}</a>`).join(' ')}</nav>
      ${a.patch ? `<details><summary>Inspect changes</summary><pre>${html(a.patch.slice(0, 32_768))}</pre>
        ${a.patch.length > 32_768 ? '<p>Preview truncated. Open changes.patch for the complete patch.</p>' : ''}</details>` : ''}
    </article>`,
    };
}
const stylesheet = `
:root{color-scheme:light dark;--bg:#f6f7fa;--card:white;--fg:#172331;--muted:#4b596c;--line:#d6dde6;--accent:#00695d;--callout:#fff0c2;--label:#694508}
@media(prefers-color-scheme:dark){:root{--bg:#10151c;--card:#1b222d;--fg:#e1eaf3;--muted:#abbacf;--line:#384453;--accent:#6bdec6;--callout:#45330e;--label:#ffe183}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:1050px;padding:3rem 5%;background:var(--bg);color:var(--fg);font:1rem/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
header,nav{display:flex;align-items:center;gap:1rem;flex-wrap:wrap}
header{justify-content:space-between;font-weight:700}
strong{font-size:.8rem;letter-spacing:.06em;text-transform:uppercase;background:var(--callout);color:var(--label);padding:.28rem .7rem;border-radius:4px}
h1{font-size:clamp(1.7rem,4vw,2.65rem);line-height:1.15;letter-spacing:-.035em;margin-bottom:.5rem}
h2{margin:2rem 0 .7rem;font-size:1.1rem}
h3{font-size:1rem;margin:0}
p{margin:.45rem 0;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:.8rem;margin:1.5rem 0}
article,.scroll{background:var(--card);border:1px solid var(--line);border-radius:10px}
article{padding:1.15rem;margin-bottom:.8rem}
.grid article{margin:0}
b{display:block;font-size:1.65rem}
meter{width:100%;accent-color:var(--accent)}
.scroll,pre{overflow:auto}
table{width:100%;border-collapse:collapse;font-size:.9rem;white-space:nowrap}
th,td{text-align:left;padding:.8rem 1rem}
td{border-top:1px solid var(--line)}
th{font-size:.8rem;color:var(--muted)}
nav,summary{margin-top:.8rem;font-size:.9rem}
a,summary{color:var(--accent);cursor:pointer}
pre{font-size:.85rem;background:var(--bg);padding:1rem}
code{color:var(--fg)}
`;
export function renderReports(experiment) {
    const e = experiment;
    const comparison = compare(e);
    const { eligiblePairs, excludedPairs, unscheduledPairs, differencePercentagePoints } = comparison;
    const tables = buildTables(e, comparison);
    const details = e.attempts.map((a, i) => attemptDetails(a, comparison.edits[i]));
    const mode = e.simulated ? 'SIMULATED' : 'LIVE';
    const label = `${mode} · ${e.status}`;
    const sample = `${eligiblePairs} eligible · ${excludedPairs} excluded · ${unscheduledPairs} unscheduled · ${e.repetitions} planned pairs`;
    const delta = value(differencePercentagePoints, ' pp', true);
    const change = differencePercentagePoints === null ? 'Inconclusive' :
        differencePercentagePoints > 0 ? 'Improvement' : differencePercentagePoints < 0 ? 'Regression' : 'Tie';
    const result = `${change} · baseline ${rate(comparison.baselineSuccessRate)} · treatment ${rate(comparison.treatmentSuccessRate)} · difference ${delta}`;
    const limitation = eligiblePairs === 0 ? 'No eligible pairs. The effect is unknown.'
        : eligiblePairs === 1 ? 'A single paired observation cannot establish a general effect.'
            : 'These repeated observations describe one fixture. They do not establish statistical significance or a general ranking.';
    const simulation = e.simulated ? 'Scripted agent behavior demonstrates scoring and reporting. It gives no evidence of Codex skill effectiveness.' : '';
    const explanation = [
        `Baseline excludes the additional skill. Treatment offers ${e.skillName}. Availability alone does not establish invocation.`,
        `Requested model — ${e.model}. Skill SHA-256 — ${e.skillHash}.`,
        'Success requires all checks within budget and only permitted edits. Timeouts and disallowed edits count as failures. Faults and incomplete pairs are excluded from success rates.',
        'Changes use treatment minus baseline. Each median paired change uses only eligible pairs with both measurements. Agent times include timeout-capped attempts. Cached input is reported separately. Patch size has no effect on quality.',
        limitation,
        'Replay creates a new run. Model output may vary.',
        ...(e.simulated ? [] : ['Live replay checks the original immutable runner image ID. Missing or changed identity requires explicit acceptance of drift.']),
        ...(e.reproductionNote ? [e.reproductionNote] : []),
    ];
    const id = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(e.runId) ? e.runId : 'RUN_ID';
    const replay = 'skillbench replay ' + id + (e.simulated ? '' : ' --live');
    const intro = [sample, simulation, e.diagnostic ?? '', e.reproductionNote && e.reproductionNote !== e.diagnostic ? e.reproductionNote : ''].filter(Boolean);
    const terminal = [
        `SkillBench · ${label} · ${e.name} (${e.runId})`,
        e.question, result, ...intro,
        ...e.attempts.map(a => `  Pair ${a.pairId} · ${a.arm} · ${a.status} · ${checkCount(a)} · ${value(a.metrics.agentWallMs, ' ms')}`),
        ...comparison.exclusions.map(row => `Excluded pair ${row.pairId} — ${row.reasons.join(', ')}`),
        limitation,
    ].map(text).join('\n');
    const markdown = [
        '# ' + md(e.name) + ' · ' + md(label), md(e.question), '**' + md(result) + '**',
        ...intro.map(md), ...tables.map(markdownTable),
        ...(details.length ? ['## Attempt evidence', ...details.map(d => d.markdown)] : []),
        '## Method and limitations', ...explanation.map(md),
        '[Locked inputs](lock.json) · [Prompt](inputs/prompt.txt) · [Skill](inputs/skill/SKILL.md) · [Comparison](comparison.json)',
        '`' + replay + '`',
    ].join('\n\n') + '\n';
    function card(name, n) {
        return `<article>${name}<b>${rate(n)}</b>${n === null ? '' :
            `<meter aria-label="${name}" min="0" max="1" value="${n}"></meter>`}</article>`;
    }
    const document = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SkillBench · ${mode} · ${html(e.name)}</title><style>${stylesheet}</style></head>
<body><header>SkillBench <strong>${html(label)}</strong></header>
<main><h1>${html(e.name)}</h1><p>${html(e.question)}</p>
<div class="grid">${card('Baseline success', comparison.baselineSuccessRate)}${card('Treatment success', comparison.treatmentSuccessRate)}
<article>${change}<b>${delta}</b></article></div>
${intro.map(line => '<p>' + html(line) + '</p>').join('')}
${tables.map(htmlTable).join('\n')}
${details.length ? '<h2>Attempt evidence</h2>' + details.map(d => d.html).join('\n') : ''}
<h2>Method and limitations</h2>${explanation.map(line => '<p>' + html(line) + '</p>').join('')}
<nav><a href="lock.json">Locked inputs</a><a href="inputs/prompt.txt">Prompt</a><a href="inputs/skill/SKILL.md">Skill</a><a href="comparison.json">Comparison</a></nav>
<p><code>${replay}</code></p></main></body></html>\n`;
    return { terminal, markdown, html: document, comparison };
}
