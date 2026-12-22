// 成本对比页词条。台账 stage=执行者（Agent 库 id / seat），不是老开发线的七工位。

const insights = {
  statCredits24h: '24h 额度消耗（credit）',
  statOps24h: '24h 执行次数',
  statCreditsTotal: '累计额度消耗',
  title: 'Agent × 模型 成本对比',
  workflowTag: '{wf} 线 {n} 单',
  colStage: 'Agent',
  colModel: '模型/轨道',
  colN: '次数',
  colIn: '输入 tokens',
  colOut: '输出 tokens',
  colCredits: 'credit（额度）',
  colMs: '均时长',
  colOk: '通过率',
  colScore: '平均分',
  note: '额度口径：Pi 直连 1 token = 1 credit，所有执行器 1:1。平均分=评审打分 1-5（只评审打，施工不自评）。分档决策看这张表拍板，不拍脑袋。',
  // 按任务 / 流程（规格 05「成本口径」：会话 → 任务 → 流程逐级汇总，sessionsUsage）
  byTask: {
    title: '按任务 / 流程',
    colTask: '任务',
    colWorkflow: '流程',
    colSession: '会话',
    noTask: '（未挂任务）',
    noNode: '（无节点名）',
    showSessions: '展开逐会话明细',
    hideSessions: '收起逐会话明细',
    empty: '还没有会话用量——跑一个任务就会记到这里。'
  }
};

export default insights;
