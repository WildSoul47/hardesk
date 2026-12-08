import { makeIdentity, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';

// 业务路由测试不需要创建全局账号。认证本身另由 auth.test 的真实会话覆盖。
export function createTestServer(opts: ServeOpts) {
  const viewer: Viewer = { id: 'test-operator', name: 'test-operator', email: 'operator@example.test', isAdmin: true };
  const identity: Identity = {
    ...makeIdentity(),
    viewer: async () => viewer,
    role: async () => 'approver',
    require: async () => viewer,
  };
  return createHardeskServer({ ...opts, identity });
}
