// 原生认证批词条（登录/邀请接受/会话壳/成员管理）——文案对照已批准原型《Hardesk-登录与项目审批》。
// 术语：实例管理员=Instance Admin 项目审批人=Project Approver 可审批=Can approve 签字=Sign-off。
const auth = {
  login: {
    title: '登录工作台',
    intro: '使用 Hardesk 账号进入你的工作台。',
    email: '邮箱',
    password: '密码',
    submit: '登录',
    failed: '邮箱或密码不正确。',
    noRegister: '本站不开放注册。没有账号？联系实例管理员获取邀请。'
  },
  invite: {
    title: '接受项目邀请',
    intro: '设置显示名称与密码，完成账号激活。',
    name: '显示名称',
    nameRequired: '请输入显示名称。',
    password: '设置密码',
    passwordHint: '至少 8 个字符。',
    passwordShort: '密码至少需要 8 个字符。',
    confirm: '确认密码',
    mismatch: '两次输入的密码不一致。',
    submit: '接受邀请',
    missingToken: '邀请链接无效：缺少 token。',
    backLogin: '返回登录',
    successTitle: '邀请已接受',
    successBody: '账号已激活。请使用受邀邮箱与新设置的密码登录。',
    toLogin: '前往登录'
  },
  shell: {
    loading: '正在确认登录状态…',
    loadFailed: '无法获取登录状态',
    toLogin: '去登录',
    roleAdmin: '实例管理员',
    roleApprover: '项目审批人',
    roleMember: '项目成员',
    logout: '退出登录',
    currentProject: '当前项目',
    noProjectAccess: '你还没有访问当前项目的权限，请联系实例管理员。'
  },
  lock: {
    approve: '你可以查看详情。签字与打回由本项目的审批人处理。'
  },
  members: {
    title: '项目成员',
    lead: '管理可访问「{project}」的成员，以及谁可以签本项目的单。',
    hint: '「可审批」只增加本项目的签字权，不授予成员管理、模型凭据或系统设置权限。',
    inviteBtn: '邀请成员',
    current: '当前成员',
    empty: '还没有成员。',
    noProject: '当前身份没有可管理的项目。',
    you: '你',
    roleOf: '{name} 在本项目的权限',
    roleMember: '成员',
    roleApprover: '可审批',
    roleNone: '移除',
    roleUpdated: '已更新 {name} 在本项目的权限。',
    removedToast: '已将 {name} 移出本项目。',
    denyTitle: '无权访问',
    denyBody: '成员管理需要实例管理员权限。',
    inviteTitle: '邀请项目成员',
    inviteEmail: '受邀邮箱',
    inviteEmailPh: 'name@example.com',
    inviteRole: '在本项目的权限',
    inviteRoleMember: '成员 · 查看与提单',
    inviteRoleApprover: '可审批 · 也能签本项目的单',
    inviteNote: '生成一次性邀请链接，直接发给受邀人；24 小时内有效，使用一次后失效。',
    inviteSubmit: '生成邀请链接',
    linkTitle: '邀请链接已生成',
    linkLabel: '邀请链接',
    linkNote: '链接发给受邀人即可。24 小时内有效，使用一次后失效；关闭后无法再次查看，请及时复制。',
    copy: '复制链接',
    copied: '已复制邀请链接',
    copyFailed: '复制失败，请手动选中链接复制。',
    sessionInvites: '本次生成的邀请',
    sessionNote: '以上为本次会话生成的邀请链接（token 仅生成时下发，刷新后不可再见）。'
  }
};

export default auth;
