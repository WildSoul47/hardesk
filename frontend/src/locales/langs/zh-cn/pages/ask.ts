// 对话页词条。
const ask = {
  title: '对话',
  fileBtn: '进件',
  askWho: '问谁',
  pickCard: '选一张 Agent 卡',
  emptyHint: '（空）选张卡，直接问——它拿自己的账本答话，材料没有的它会说不知道。',
  you: '你',
  card: '卡',
  inputPh: '问点什么？（回车发送）',
  send: '问',
  fileModalTitle: '直进件（验收标准必须写硬：可验证、带命令、划边界）',
  fileTitleLabel: '任务标题（一句话，动词开头）',
  fileTitlePh: '如：给 XX 页加 YY 功能',
  fileAcceptLabel: '验收标准（分条；可验证、带命令、划边界）',
  fileAcceptPh: '1. …\n2. pnpm test 全绿\n3. 不动 XX（边界）',
  workflowLabel: '工作流',
  workflowDefault: '默认开发线',
  cancel: '取消',
  fileConfirm: '进件',
  filedToast: '已进件 {id}：{title}（走标准链：PM→规划→实现→评审→T0/人签）',
  filedWorkflow: '走工作流 {name}',
  agentReply: '—— {name}（{role}）答 ——',
  optSkills: '·技能:{list}',
  optModePlan: '/只出方案',
  optModeAsk: '/只问答',
  optModeImplement: '/专注施工'
};

export default ask;
