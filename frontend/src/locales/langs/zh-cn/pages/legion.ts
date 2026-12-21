// 军团遗留词条：只剩画布节点抽屉（flow.tsx 的 saveAgentCard/AgentEditor）与
// 设置页 models-section 还在引用的键；Agent 库页的新词条在 pages/agents.ts。
const legion = {
  tabs: { basic: '基础', prompt: 'Prompt', skills: '技能', mcp: 'MCP', advanced: '高级' },
  form: { name: '名称', role: '角色', model: '模型', harness: 'Harness', mode: '行为模式', thinking: '思考强度', desc: '描述' },
  promptLabel: 'System Prompt（卡的人设与行为指令）',
  promptPlaceholder: '这张卡怎么做人、怎么干活……',
  skillsHint: '绑定技能——pinned=全文注入（必带），auto=按需取用（池），disabled=保留绑定但不注入',
  pickSkill: '选技能',
  remove: '删',
  addSkillBtn: '＋ 绑定技能',
  mcpHint: '从全局列表选择此 Agent 所需的连接。首批只有 Pi 规划执行能调用全局核准的只读工具。',
  mcpAdminOnly: '仅实例管理员可以查看登记列表并添加选择。',
  mcpEmpty: '全局登记列表中没有已启用的 MCP 服务器。',
  mcpUnregistered: '未登记',
  mcpUnavailable: '无法查看登记列表',
  mcpRemove: '移除 MCP 选择：{name}',
  mcpStale: '保存前请先移除已不可选的新增 MCP 选择。',
  budgetLabel: '单次调用预算上限（credits，空=不限）',
  budgetHint: '与「使用统计」同口径（Pi 直连 1 token＝1 credit）。跑的过程中累计，一到上限就终止，任务停下等人；重试的每一次各算各的。',
  retryLabel: '最大重试次数（空=不自动重试）',
  retryHint: '只对重试有用的没跑完生效：超时、模型调用失败、输出无法解析。预算耗尽、配置错误、Key 被拒或余额不足不重试。',
  paramsLabel: '模型参数（JSON：temperature/maxTokens/topP，空=默认）',
  saveBtn: '保存（全链校验后生效）',
  modeOptAuto: '自主',
  modeOptPlan: '方案',
  modeOptAsk: '问答',
  modeOptImplement: '施工',
  skillPinned: '必带（pinned）',
  skillAuto: '池（auto）',
  skillDisabled: '禁用',
  toast: {
    savedNoRestart: '已保存 {slug}——卡级字段已生效（无需重启）',
    savedRestart: '已保存 {slug}——触及启动快照配置（workflow/PM 指向/顶层 harness），需重启引擎后完全生效',
    notFound: '找不到卡 {slug}'
  }
};

export default legion;
