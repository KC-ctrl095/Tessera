// This older ledger has no updated_at or task call to tie it to a turn. Ask
// for the saved goal by name rather than assuming it belongs to the last reply.
export async function showSqlitePlan(p) {
  await p.waitFor(`document.querySelector('.pane.focused .notice-switch, .pane.focused .turn-fold-head')`);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type('/goal');
  await p.click('.pane.focused .composer .send-btn[aria-label="Send"]');
  await p.waitFor(`document.querySelector('.pane.focused .transcript .goal-details')`);
  return '.pane.focused .turn-fold-head:is(.plan-heading, :has(> .work-mark > .plan-mark))';
}
