// Quick tool-calling check run when a model is added. Uses an in-memory workspace.
import { chat } from './llm.js';
import { TOOLS, findUnique } from './agent.js';
import { ISSUE_SCHEMA } from './prompts.js';

const SEED = {
  'outline.md': '# The Salt Ledger\n\nProtagonist: Mara Venn, harbor clerk. Grey eyes, a scar across her left palm.\n\n## 1. The ledger\n- Mara finds a falsified entry.',
  'story/01.md': 'Mara Venn turned the ledger toward the lamp. The ink on line forty was a shade too fresh. She rubbed her thumb across it and her green eyes narrowed.\n\nOutside, the harbor bell rang the half hour.\n',
};

function exec(fs, name, a) {
  if (name === 'list_files') return Object.keys(fs).join('\n');
  if (name === 'read_file') return fs[a.path] ?? 'ERROR: no such file';
  if (name === 'write_file') { fs[a.path] = String(a.content ?? ''); return 'OK'; }
  if (name === 'edit_file') {
    const t = fs[a.path]; if (t == null) return 'ERROR: no such file';
    const h = findUnique(t, a.old_text); if (h.error) return 'ERROR: ' + h.error;
    fs[a.path] = t.slice(0, h.start) + a.new_text + t.slice(h.end); return 'OK';
  }
  if (name === 'delete_file') { delete fs[a.path]; return 'OK'; }
  if (name === 'search') return Object.entries(fs).filter(([, t]) => t.toLowerCase().includes(String(a.query).toLowerCase())).map(([p]) => p).join('\n') || 'No matches';
  return 'ERROR: unknown tool';
}

async function loop(settings, model, task, fs, max = 8) {
  const msgs = [{ role: 'system', content: 'You work on story files using the tools. Make changes only with tools. Keep replies short.' }, { role: 'user', content: task }];
  let calls = 0, bad = 0;
  for (let i = 0; i < max; i++) {
    const r = await chat(settings, model, { messages: msgs, tools: TOOLS, tool_choice: 'auto', temperature: 0.3, max_tokens: 4000 });
    const m = r.choices[0].message || {};
    const tcs = m.tool_calls || [];
    msgs.push({ role: 'assistant', content: m.content ?? null, ...(tcs.length ? { tool_calls: tcs } : {}) });
    if (!tcs.length) return { calls, bad, final: m.content || '' };
    for (const tc of tcs) {
      calls++;
      let out;
      try { out = exec(fs, tc.function.name, JSON.parse(tc.function.arguments || '{}')); } catch { bad++; out = 'ERROR: invalid JSON arguments'; }
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: out });
    }
  }
  return { calls, bad, final: '' };
}

export async function checkModel(settings, model, onStep = () => {}) {
  const results = [];
  const t = async (name, fn) => {
    onStep(name);
    try { results.push({ name, ...(await fn()) }); } catch (e) { results.push({ name, pass: false, detail: e.message }); }
  };
  await t('Tool call', async () => {
    const fs = structuredClone(SEED);
    const r = await loop(settings, model, "What is the protagonist's eye colour? Check outline.md.", fs, 4);
    return { pass: r.calls > 0 && /grey|gray/i.test(r.final) && !r.bad, detail: `${r.calls} tool call(s)` };
  });
  await t('Multi-step edit', async () => {
    const fs = structuredClone(SEED);
    const r = await loop(settings, model, 'Check story/01.md against outline.md for continuity errors about the protagonist and fix them with edit_file. Change nothing else.', fs);
    const s = fs['story/01.md'];
    return { pass: /grey|gray/i.test(s) && !/green/i.test(s) && s.includes('harbor bell') && !r.bad, detail: `${r.calls} tool call(s)` };
  });
  await t('Long write', async () => {
    const fs = structuredClone(SEED);
    const r = await loop(settings, model, 'Write the next scene (about 500 words, with dialogue) where Mara confronts the magistrate, and save it to story/02.md with write_file.', fs, 5);
    const w = (fs['story/02.md'] || '').trim().split(/\s+/).filter(Boolean).length;
    return { pass: w >= 300 && !r.bad, detail: `${w} words` };
  });
  await t('JSON report', async () => {
    const r = await chat(settings, model, { temperature: 0.2, max_tokens: 2000,
      messages: [{ role: 'system', content: 'Report continuity issues as JSON {"issues":[...]} with file, quote, problem, fix_type ("auto"|"needs_author"), replacement.' },
        { role: 'user', content: Object.entries(SEED).map(([p, t]) => `<file path="${p}">\n${t}\n</file>`).join('\n') }],
      response_format: { type: 'json_schema', json_schema: { name: 'issues', strict: true, schema: ISSUE_SCHEMA } } });
    const j = JSON.parse((r.choices[0].message?.content || '').replace(/^```(json)?|```$/g, '').trim());
    return { pass: Array.isArray(j.issues), detail: `${j.issues?.length ?? 0} issue(s)` };
  });
  const editOk = results.slice(0, 3).every((r) => r.pass);
  return { tools: editOk ? 'ok' : 'fail', json: results[3].pass, results };
}
