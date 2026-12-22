// outcome（丁档，2026-12-22）：验收目标在任务台里的展示文案；en-us 同名模块照此形状（缺键＝类型报错）。
const outcome = {
  title: '验收目标',
  none: '这张单没带验收目标（走到验收目标闸会直接通过）',
  description: '交付要求',
  rubric: '评分标准',
  maxIterations: '修订上限',
  iterationsCount: '{n} 次',
  evaluator: '评估者',
  evaluatorPinned: '{name} · 第 {n} 版（提单时冻结）',
  evaluations: '评估记录',
  evaluationEmpty: '还没有评估记录',
  iterationN: '第 {n} 次评估',
  summaryEmpty: '（评估者没写摘要）',
  gaps: '缺项',
  viewVerdict: '看《验收结论》',
  viewVerdictFailed: '《验收结论》没交上来',
  loadFailed: '读取失败：{msg}',
  // 五种结论各一句人话（规格 08 的评估结论表）
  verdict: {
    needs_revision: '有缺口：缺项已送回执行者重做',
    satisfied: '达标：可以交付',
    max_iterations_reached: '修订额度用完仍未达标：已有文件保留，等人工处置',
    failed: '评估没跑成：不占修订额度，可点「继续」重评',
    interrupted: '评估被人打断：不占修订额度，可点「继续」重评',
  },
};

export default outcome;
