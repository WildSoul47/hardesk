// i18n（Slice 8 批 5）：词条直接平移自 Vue 版 langs/ 目录（zh-cn=真相源结构原封）。
// 键结构语言无关（page.* / route.* / common.*）；消费层从 $t 换 t，键零改动。
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import zhCN from './locales/langs/zh-cn';
import enUS from './locales/langs/en-us';

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      'zh-CN': { translation: zhCN as never },
      'en-US': { translation: enUS as never },
    },
    fallbackLng: 'en-US',
    // 词条自 vue-i18n 平移（{n} 单花括号）——把 i18next 插值定界符对齐成同款，全部 t() 统一生效
    interpolation: { escapeValue: false, prefix: '{', suffix: '}' },
    detection: { caches: ['localStorage'], lookupLocalStorage: 'i18nextLng' },
  });

export default i18n;
