# SKILLS/ 技能库合同书

> 格式 100% 兼容 [Anthropic Claude Skills](https://github.com/anthropics/skills)（hub 同款）——目录名即 identifier，可直接吃 GitHub 生态的技能。

## 目录结构

```
SKILLS/
  <identifier>/          # 目录名 = 绑定键（kebab-case）
    SKILL.md             # 必需：frontmatter + 正文
    <参考材料文件…>       # 可选：随技能捆绑的参考文件（名册进卡，正文里引用）
```

## SKILL.md 格式

```markdown
---
name: 技能名（人读）
description: 一句话说清什么时候用这个技能（模型靠它决定要不要用）
---
（正文 = 给模型看的操作说明/纪律/流程）
```

- frontmatter `name`/`description` 应写；**无 frontmatter 时兜底**：name=首个 H1，description=首段（截 300 字）
- `description` 是模型的路由依据——写「什么时候用」而不是「这是什么」

## 卡片绑定（hardesk.json）

```json
{ "agents": [{ "slug": "implementer", "...": "...",
  "skills": ["tdd-red-green", { "identifier": "copywriting", "mode": "auto" }] }] }
```

- 裸字符串 = `pinned`（懒升级，向后兼容）
- `mode` 三态：
  - **pinned**：正文**全文注入**该卡 systemPrompt（每问必带，费上下文但最可靠）
  - **auto**：进军团技能池（编制面/`/api/skills` 可见；activateSkill 惰性加载随 Slice 3 工具层）
  - **disabled**：不注入、界面标禁用（保留绑定不断根）
- 校验：identifier 必须存在于 SKILLS/，mode 枚举合法——配置入口（PUT /api/config / resolveCfg）人话报错

## 行为模式档（同节可选）

```json
{ "mode": "plan" }
```

`auto`（自主执行，缺省）/ `plan`（只出方案不动工）/ `ask`（问答不改东西）/ `implement`（专注施工，方案上游给）。
提示词随卡注入；**硬闸**（plan/ask 档禁施工的引擎级拦截）随 Slice 3 工位接线落。

## 引擎消费点

| 场景 | 行为 |
|---|---|
| 观察窗对话（选卡直接问） | pinned 正文 + 模式提示注入 systemPrompt |
| 工位施工（规划/实现/评审） | 同上（realAdapter profileOf 富化） |
| `/api/skills` | 技能列表 + 绑定统计 + 军团技能池 |

## 纪律

- 技能是**纪律与流程**的载体，不是知识库（那是 KNOWLEDGE/ 的职责）——一个技能教「怎么做某类事」
- 技能文件改动随 git 走评审；缓存随配置保存（PUT /api/config）失效

## 从 GitHub 生态导入（零代码，格式 100% 兼容）

我们的 SKILL.md 格式完全兼容 [Anthropic Claude Skills](https://github.com/anthropics/skills)。你可以直接从 GitHub 搬技能：

```bash
# 克隆官方技能仓库（或任何兼容仓库）
git clone --depth 1 https://github.com/anthropics/skills /tmp/claude-skills

# 把有用的复制进来（目录名=identifier）
cp -r /tmp/claude-skills/skills/pdf /path/to/your/repo/SKILLS/pdf
cp -r /tmp/claude-skills/skills/data-analysis /path/to/your/repo/SKILLS/data-analysis

# 观察窗 PUT /api/config 保存（技能缓存失效重读）或重启引擎
```

社区技能仓库（都在 GitHub 上持续更新）：
- [anthropics/skills](https://github.com/anthropics/skills) — Anthropic 官方（pdf/数据分析/文档写作等）
- [lobehub/lobe-chat](https://github.com/lobehub/lobe-chat) — LobeHub 的技能聚合（生态入口）
- 各种个人/团队发布的 skills 仓库（搜 "claude skills" 或 "SKILL.md"）
