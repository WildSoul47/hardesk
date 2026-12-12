// 平移词条的宽松环境类型（Vue 仓的 typings/app.d.ts 不随行）：
// React 侧不复制 elegant-router 的 RouteKey 强类型——I18nRouteKey 放宽为 string，
// 键完整性由 zh 源+en typeof 形状约束继续保（见 langs/README.md）。
declare namespace App {
  namespace I18n {
    type I18nRouteKey = string;
    type Schema = Record<string, unknown>;
    type LangType = string;
  }
}
