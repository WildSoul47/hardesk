// outcome (tier D, 2026-12-22) — typed after the zh-cn module (missing keys = type errors).
import zh from '../../zh-cn/pages/outcome';

const outcome: typeof zh = {
  title: 'Outcome goal',
  none: 'This task carries no outcome goal (an outcome gate lets it pass straight through)',
  description: 'Deliverables description',
  rubric: 'Scoring rubric',
  maxIterations: 'Revision cap',
  iterationsCount: '{n} times',
  evaluator: 'Evaluator',
  evaluatorPinned: '{name} · v{n} (frozen when filed)',
  evaluations: 'Evaluations',
  evaluationEmpty: 'No evaluations yet',
  iterationN: 'Evaluation #{n}',
  summaryEmpty: '(no summary from the evaluator)',
  gaps: 'Gaps',
  viewVerdict: 'View the verdict report',
  viewVerdictFailed: 'No verdict report was delivered',
  loadFailed: 'Failed to load: {msg}',
  verdict: {
    needs_revision: 'Gaps found: sent back to the executor to redo',
    satisfied: 'Met: ready to deliver',
    max_iterations_reached: 'Revision cap exhausted without meeting the goal: files kept, waiting for a human',
    failed: 'Evaluation did not complete: does not count against the cap; press “Resume” to re-evaluate',
    interrupted: 'Evaluation was interrupted: does not count against the cap; press “Resume” to re-evaluate',
  },
};

export default outcome;
