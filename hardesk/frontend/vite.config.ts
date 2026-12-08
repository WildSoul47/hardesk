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
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  server: {
    port: 4320,
    proxy: {
      // changeOrigin:false（原生认证批）：保留浏览器 Host（localhost:4320）转发——Better Auth 对
      // 写操作做 Origin 校验且允许 localhost 动态端口；改成 true 会把 Host 重写成 4319，与页面
      // Origin 对不上而被拒。生产为同源部署（无代理），不受影响。
      '/api': { target: 'http://127.0.0.1:4319', changeOrigin: false }, // 同源喂引擎 serve（Hono 后）
      '/trpc': { target: 'http://127.0.0.1:4319', changeOrigin: false }, // 批 4 tRPC
    },
  },
})
