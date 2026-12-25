import { mock } from './cdp.mjs';

export const goal = 'Prepare the exhibit labels for the opening';
const steps = [
  'Collect the draft labels', 'Check the names and dates', 'Match each label to its object',
  'Compare the labels with the inventory', 'Read the longer labels aloud',
  'Review the new room numbers on the floor plan', 'Send the proof to the print desk',
  'Make an optional large-print sample', 'Check the type size at reading distance',
  'Pack the labels by room', 'Label the spare copies', 'Hand the final set to the front desk',
];
export const condition = 'Each label matches the inventory and fits on its display stand.';
export const evidence = 'Compared the final proof with the inventory, room by room. The dates and titles agree with the inventory. Two labels were shortened and checked again on the smaller display stands. The print desk reviewed a full-size proof and confirmed the type is still readable at arm’s length. The optional sample was not needed.';
export const scenes = {
  working: { phase: 'working', plan: ['done', 'done', 'done', 'in_progress', 'pending', 'pending', 'pending', 'pending'] },
  blocked: { phase: 'blocked', plan: ['done', 'done', 'done', 'blocked', 'pending', 'pending', 'pending', 'pending'] },
  checking: { phase: 'checking', plan: Array(8).fill('done') },
  unmet: { phase: 'unmet', plan: Array(8).fill('done'), check: 'unmet', evidence: 'The proof for the smallest stand is two lines too long.' },
  done: { phase: 'done', plan: [...Array(7).fill('done'), 'skipped'], check: 'met', evidence },
  plan: { phase: 'paused', plan: ['done', 'pending', 'pending'], goal: '' },
  twelve: { phase: 'working', plan: ['done', 'done', 'done', 'in_progress', ...Array(8).fill('pending')] },
  mixed: { phase: 'done', plan: [...Array(7).fill('done'), 'skipped'], check: 'unverifiable', evidence: 'The floor plan has not arrived.' },
  set: { phase: 'set', plan: [] },
};
/** The plan's line in the conversation (the goal strip above the composer is gone). */
export const head = '.pane.focused .item-fold .turn-fold-head:not([hidden])';

export async function seedGoal(p, name, { newPane = false, replace = false, task: extra, running = scenes[name].phase === 'working', id = `ses_goal_${name}` } = {}) {
  const s = scenes[name];
  const task = {
    goal: s.goal ?? goal,
    plan: s.plan.map((status, i) => ({ status, text: steps[i] })),
    ...(name === 'plan' || name === 'set' ? {} : { done_criteria: [condition], criteria: [{ status: s.check ?? 'unchecked', evidence: s.evidence ?? '' }] }),
    ...(name === 'done' ? {
      decisions: ['Use the smaller stand for the first label.'],
      constraints: ['Leave room for the label holders.'],
      artifacts: ['Final label proof'], notes: ['The print desk has a spare copy.'],
    } : {}),
    ...extra,
  };
  const f = await mock('/__mock/goal-scene', { id, task, running, answer: name === 'done' ? 'The proof is ready for the print desk.' : undefined });
  if (f.id !== id) throw new Error('Could not seed goal scene: ' + JSON.stringify(f));
  if (!replace) await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, ${newPane ? '{beside: true}' : '{pane:m.workspace.focused()}'}))`);
  // Live scenes have a heading with the count; the others the finished turn's one line.
  await p.waitFor(`document.querySelector('${head}')?.querySelector(${JSON.stringify(running ? '.plan-progress, .plan-goal' : '.turn-fold-sum')})`);
}
