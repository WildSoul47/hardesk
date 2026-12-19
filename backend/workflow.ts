// 工作流文档合同（类型、常量、校验器、节点参数读取）自批 8 起住在仓库根 shared/schemas/workflow.ts——
// 画布的即时校验在前端跑同一份，不再各抄一套。Zod 入口在同目录的 workflowDoc.ts。这里原样转出，后端各处的导入路径不变。
export * from '../shared/schemas/workflow.js';
export * from '../shared/schemas/workflowDoc.js';
