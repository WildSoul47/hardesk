# hardesk 引擎镜像——部署与开源安装路径二合一（Slice 8 后）。
# 模型：仓住卷（workspace named volume，引擎在容器内 git clone/施工——绝不信任宿主挂载）。
# 构建：docker build -t hardesk-engine .
# 运行：见 docker/deploy.yml（engine + engine-pg 一对）

# —— 阶段 1：构建 React 观察窗产物 ——
# 依赖真相：frontend 的 tsc 引用 backend/trpc/tsconfig.types.json（tRPC 类型直通，入参 schema 在仓库根 shared/），
# 故构建阶段须带引擎根依赖 + backend 源 + shared 源一起编。
FROM node:24-alpine AS webbuild
WORKDIR /app
RUN corepack enable
# 引擎根依赖（backend 类型图需要）+ frontend 依赖（自有解析域）
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY backend ./backend
COPY shared ./shared
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./frontend/
RUN cd frontend && pnpm install --frozen-lockfile
COPY frontend ./frontend
RUN cd frontend && pnpm build

# —— 阶段 2：引擎运行时（node+git+harness 自带）——
FROM node:24-alpine
# git=坞位/worktree/合并必需；openssh=私有仓 clone；tzdata=时间戳稳定
RUN apk add --no-cache git git-lfs openssh-client tzdata && corepack enable
WORKDIR /engine
# 先装依赖（层缓存友好）
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
# 引擎源码 + 前后端共用的 schema + 前端产物
COPY backend ./backend
COPY shared ./shared
COPY scripts ./scripts
COPY examples/first-workflow ./examples/first-workflow
COPY --from=webbuild /app/frontend/dist ./frontend/dist
# git 身份（坞位内 commit 用；可用构建/运行 env 覆盖）
ENV GIT_AUTHOR_NAME=hardesk-legion GIT_AUTHOR_EMAIL=legion@hardesk.local \
    GIT_COMMITTER_NAME=hardesk-legion GIT_COMMITTER_EMAIL=legion@hardesk.local
RUN git config --global user.name "$GIT_AUTHOR_NAME" && git config --global user.email "$GIT_AUTHOR_EMAIL" \
    && git config --global init.defaultBranch master && git config --global core.autocrlf false
EXPOSE 4319
# 单项目形态：先用一次性容器把目标仓放入 /workspace/main，再启动工作台与执行循环。
ENV HARDESK_BIND=0.0.0.0 HARDESK_PORT=4319
CMD ["node", "--import", "tsx", "backend/cli.ts", "start", "--web", "--repo", "/workspace/main", "--interval", "10000"]
