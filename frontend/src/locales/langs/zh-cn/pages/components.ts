// 公共组件词条：任务台弹窗 + 拆解草案抽屉 + 布局杂项（项目切换器/页脚）。
const components = {
  taskAction: {
    title: '任务台',
    task: '任务',
    titleLabel: '标题',
    status: '状态',
    mergeBtn: '签字合并',
    mergeHint: '签字合并？（git --no-ff 合入 + 复验 + 删支清坞位）',
    mergingBtn: '合并中…',
    retryMergeBtn: '重试合并',
    retryMergeHint: '重试合并？（瞬态环境故障处置后重跑合并闭环——git 重合入+复验+清坞位；不打回施工）',
    retryMergeEscalatedHint: '重试合并？（合并失败升级单专用：环境处置后重跑合并闭环。其他升级单请走打回/废弃）',    resumeHead: '打回重做（填定向意见，实现者下一拍带着意见改）：',
    resumePh: '如：只补 X，不动 Y',
    resumeBtn: '打回重做',
    abandonBtn: '废弃此单',
    abandonHint: '废弃？（军团永不再处理此单；可填废因进备注框。打回=返工重做，废弃=否决终结——别再搞混）',
    escalatedHead: '升级单处理：打回重做（填定向意见，实现者下一拍带着意见改）：',
    escalatedResumePh: '如：先修 Z 再继续，验收补 W',
    escalatedAbandonHint: '废弃？（升级单终结，军团不再处理；升级记录与战报自动闭环）',
    revertBtn: '回滚此次合并',
    revertHint: '回滚？（git revert 该合并提交 + 回滚率熔断检查，超过阈值自动压下 T0）',
    runningHead: '该状态军团自转处理中（看板 5s 自刷）。要人为终结此单：',
    abandonReasonPh: '废因（可空，进档案）',
    runningAbandonHint: '废弃？（军团永不再处理此单；在途施工的下一拍即停）',
    terminalHint: '终态单：军团不再处理此单，分支坞位已清。归档=移出活跃看板留档（不删记录，?archived=1 可查回）。',
    archiveBtn: '归档留档',
    archiveHint: '归档？（不可逆——归档后从活跃看板消失；留档不删，?archived=1 可查回）',
    archivedToast: '已归档 {id}（移出活跃看板，?archived=1 可查回）',
    noteRequired: '打回必须带定向意见（反馈线生效的关键）',
    mergedToast: '已签字合并 {id} → {sha}（git 闭环+清坞位）',
    retryMergedToast: '已重试合并 {id}（预算归零重跑，git 闭环+清坞位）',
    resumedToast: '已打回重做（意见已进反馈线）',
    revertedToast: '已回滚（git revert+回滚率熔断检查）',
    abandonedToast: '已废弃 {id}（军团不再处理，分支坞位随清理）'
  },
  // 引擎运行/空闲（/stats：loopRunning，缺省按心跳计龄）——看板顶条 + 任务台共用
  engine: {
    title: '引擎',
    running: '引擎运行中',
    idle: '引擎空闲',
    unknown: '引擎状态未知',
    unreachable: '引擎状态未知（serve 不可达）',
    heartbeatAgo: '心跳 {n} 秒前',
    heartbeatLast: '最近心跳 {t}',
    heartbeatNever: '尚无心跳记录',
    idleHint: '循环未在跳——拉起前任务不会推进（hardesk start）。',
    activeCount: '{n} 个在途任务'
  },
  // 任务状态人话（原始枚举留在 title 里备查）
  taskStatus: {
    intake: '进件',
    planning: '规划中',
    awaiting_decompose: '等拆解',
    implementing: '施工中',
    reviewing: '评审中',
    awaiting_merge: '待签字合并',
    merged: '已合并',
    blocked: '阻塞',
    escalated: '已升级',
    abandoned: '已废弃',
    awaiting_human: '等人',
    completed: '已完成'
  },
  // 任务事件摘要（/api/events/:id）：最近问题 / 备注 / 合并提交；hold=等人单停留原因（手搓流水线）
  taskEvents: {
    title: '事件',
    issue: '最近问题',
    note: '最近备注',
    mergeCommit: '合并提交',
    mcpCalls: 'MCP 调用',
    mcpOutcome: { success: '成功', denied: '已拦截', failed: '失败' },
    mcpReason: { disabled: '连接已停用', not_selected: 'Agent 未选择连接', not_approved: '工具已不再核准',
      not_granted: '工具不在授权范围内', invalid_arguments: '参数不符合核准定义', tool_changed: '服务端工具定义已变化',
      mcp_request_failed: '工具请求失败' },
    loadFailed: '读取失败：{msg}',
    tickTimeoutDetail: '{phase} 阶段执行 {elapsed}s 超时（上限 {limit}s）',
    waiting: '在等什么',
    holdKind: {
      signoff: '等签字',
      deliver: '交付不齐',
      ask: 'Agent 提问',
      loop_cap: '连续退回',
      flow_broken: '流程坏了',
      unmerged: '有未合并改动',
      run_failed: '没跑完',
      input_missing: '缺输入',
      command_missing: '命令没登记'
    },
    signoffApprove: '通过',
    signoffReject: '打回',
    signoffNoteLabel: '打回意见（必填）',
    signoffConfirm: '确认打回',
    signoffApprovedToast: '已通过签字，任务继续',
    signoffRejectedToast: '已打回（意见已进反馈线）',
    resumeBtn: '继续',
    resumeNoteLabel: '说明（可选，会交给停着的节点）',
    resumeConfirm: '确认继续',
    resumedToast: '已继续（说明已交给停着的节点）',
    kind: {
      escalation: '升级 {severity}',
      gateFail: '{gate} 闸未过',
      reviewFailed: '{gate} 评审未出结论',
      mergeFailed: '合并失败（{stage}）',
      mergeConflict: '合并冲突',
      tickTimeout: '拍超时',
      toState: '转入{status}'
    }
  },
  // 任务产物（/api/tasks/:id/artifacts，手搓流水线）：无产物整段不渲染，展开才拉内容
  taskArtifacts: {
    title: '产物',
    version: '第 {n} 版',
    from: '来自「{producer}」',
    noContent: '（无内容）',
    kind: {
      doc: '文档',
      file: '文件',
      log: '命令输出',
      diff: '代码改动'
    }
  },
  decompose: {
    title: '拆解草案人审',
    waiting: '等拆解',
    pmOpinion: 'PM 意见：{reason}',
    noDraft: '无未决草案（可能已裁决过）',
    subPh: '子单标题',
    remove: '删',
    acceptPh: '验收标准（必须写硬：可验证、带命令、划边界）',
    rejectBtn: '毙（退回重拆）',
    approveBtn: '放行（按当前稿件建子单）',
    noValid: '无有效子单（标题与验收均非空）——加子单或毙单',
    dropConfirm: '有 {n} 个空壳子单将被丢弃，继续放行？',
    rejectConfirm: '毙掉这份拆解草案？父单将退回（P1 升级等 PM 重拆或人接管）'
  },
  // 进件材料（聊天页进件、画布提单、任务台补交共用）
  intake: {
    materialsLabel: '附带材料',
    materialsOptional: '（可选）',
    materialsCount: '{n} / {max}',
    materialsHelp: '每段材料是一份产物，节点在「需要的进件材料」里按名称接收。',
    nameLabel: '材料名',
    namePh: '材料名',
    contentLabel: '材料正文',
    contentPh: '粘贴材料内容',
    remove: '删除这份材料',
    add: '添加一份材料',
    rowUnnamed: '给这份材料起个名字',
    rowSheetName: '「任务单」是任务自带的那份产物，材料换个名字',
    rowDup: '和上面第 {n} 份重名',
    rowEmpty: '正文是空的——填上内容，或删掉这一行',
    submitBtn: '补交材料',
    submitHelp: '任务在等这些材料。补齐后自动从停下的地方继续。',
    submitConfirm: '补交并继续',
    submitAddedToast: '已补交材料：{names}',
    submitResumedToast: '已补交材料，任务继续',
    cancel: '取消'
  },
  layout: {
    projectLabel: '项目：{name}',
    projectBadge: '📦 项目：{name}',
    footer: 'hardesk · 军团执行核（Business OS harness）'
  }
};

export default components;
