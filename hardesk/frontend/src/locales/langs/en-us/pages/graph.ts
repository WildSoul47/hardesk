// Merge graph page messages (en) — typed against the zh-cn module.
import zhGraph from '../../zh-cn/pages/graph';

const graph: typeof zhGraph = {
  title: 'Merge Graph',
  legendHint: 'Grey vertical line = master trunk; colored lines = task branches merging in; hover a dot for details',
  limitOpt: 'Last {v}',
  mergedInto: ' ⟵ merged to master',
  legendTitle: 'Task Legend',
  legendStatus: ' ({s})',
  taskTip: ' · task {title} ({status})',
  commitTitle: 'Commit Details',
  dSha: 'sha',
  dSubject: 'Subject',
  dAuthor: 'Author',
  dTime: 'Time',
  dOwner: 'Owner',
  trunkTag: 'Trunk commit (not a task branch)'
};

export default graph;
