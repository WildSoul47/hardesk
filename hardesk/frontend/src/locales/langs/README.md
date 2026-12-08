# 语言包目录（可扩充结构）

一语言一目录；zh-cn 是**单一真相源**（`App.I18n.Schema` 由它派生，见 `src/typings/app.d.ts`）。

```
langs/
  zh-cn/                 ← 源语言：加键先改这里
    index.ts             ← 装配（scaffold + route + pages/*）
    scaffold.ts          ← soybean 脚手架词条（system/common/request/theme/page.login+home/form/dropdown/icon/datatable）
    route.ts             ← 菜单/标签页/文档标题（Record<I18nRouteKey> 锚：elegant-router 加路由漏键=类型报错）
    pages/<view>.ts      ← 一页一模块（新增页面=加一个模块文件+index.ts 挂上）
  en-us/                 ← 每个模块 import type zh 同名模块为形（缺键=类型报错）
  README.md
```

## 加键（改文案）

1. `zh-cn/pages/<view>.ts` 加键
2. `en-us/pages/<view>.ts` 同键翻译（类型强制，漏了编译不过）
3. 页面里 `$t('page.<view>.<key>')`；插值用命名参数：zh 写 `{name}`，调用 `$t(key, { name })`

## 加语言（如 ja-JP）

1. `typings/app.d.ts`：`LangType` 联合加 `'ja-JP'`
2. 复制 `en-us/` 目录为 `ja-jp/`，逐模块翻译（类型锚照旧指向 zh-cn）
3. `locales/locale.ts` 注册表加一行 `'ja-JP': jaJP`
4. 补三张映射表：`locales/naive.ts`（naive-ui 语言包）、`locales/dayjs.ts`（dayjs locale）、
   `store/modules/app` 的 `localeOptions`（下拉显示名）
5. 设置页「常规→界面语言」自动出现新选项（选项来自 localeOptions）

## 术语表（en 已定调，新语言沿用同一概念）

军团=Legion 工位=Station 战报=Report 坞位=Dock 合线图=Merge Graph 便签=Sticky Note
拆解=Decompose 提案=Proposal 签字合并=Sign-off 闸门=Gate 台账=Ledger

## 不进 i18n 的东西

页面里从后端来的动态中文（任务标题、战报内容、工作流节点名）是**数据不是 UI**——不抽词条。
