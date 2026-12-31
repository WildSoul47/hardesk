import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import tanstackRouter from '@tanstack/router-plugin/vite'
import path from 'node:path'

// https://vite.dev/config/
export default defineConfig({
  // TanStack Router 文件路由插件必须先于 react 插件（官方要求）；路由树生成在 dev/build 时自动重写
  plugins: [tanstackRouter({ target: 'react', autoCodeSplitting: true }), react(), tailwindcss()],
  resolve: {
    // @shared：仓库根 shared/（前后端按值共用的 Zod schema）。它在 frontend/ 之外，开发服务器默认不伺服根目录外的
    // 文件，所以下面 server.fs.allow 把上一级放开。
    alias: { '@': path.resolve(import.meta.dirname, './src'), '@shared': path.resolve(import.meta.dirname, '../shared') },
    // 仓库根和 frontend/ 各装了一份 zod（同一个版本号，物理上是两份目录）。shared/ 里的 schema 与前端代码必须
    // 用同一个实例（跨实例的 instanceof 判断会失效、包体也会翻倍），所以 zod 一律从 frontend/ 解析。
    dedupe: ['zod'],
  },
  server: {
    fs: { allow: ['..'] },
    // 4330（2026-12-31 从 4320 挪来）：4320 让给各项目的 hardesk 实例（一个项目一个实例，game-rea=4320），号段见 Projects/docker-ports.md
    port: 4330,
    proxy: {
      // changeOrigin:false（原生认证批）：保留浏览器 Host（localhost:4330）转发——Better Auth 对
      // 写操作做 Origin 校验且允许 localhost 动态端口；改成 true 会把 Host 重写成 4319，与页面
      // Origin 对不上而被拒。生产为同源部署（无代理），不受影响。
      '/api': { target: 'http://127.0.0.1:4319', changeOrigin: false }, // 同源喂引擎 serve（Hono 后）
      '/trpc': { target: 'http://127.0.0.1:4319', changeOrigin: false }, // 批 4 tRPC
    },
  },
})
