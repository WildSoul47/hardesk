// 成本对比页词条。
const insights = {
  statCredits24h: '24h 额度消耗（credit）',
  statOps24h: '24h 执行次数',
  statCreditsTotal: '累计额度消耗',
  title: '工位 × 模型 成本对比',
  workflowTag: '{wf} 线 {n} 单',
  colStage: '工位',
  colModel: '模型/轨道',
  colN: '次数',
  colIn: '输入 tokens',
  colOut: '输出 tokens',
  colCredits: 'credit（额度）',
  colMs: '均时长',
  colOk: '通过率',
  colScore: '平均分',
  note: '额度口径：zcode 轨 ÷1.5（GLM 自家 plan 加成通道，1 credit 花 1.5 用量）、pi 直连 ÷1.0。平均分=评审打分 1-5（只评审打，施工不自评）。分档决策看这张表拍板，不拍脑袋。'
};

export default insights;
