import { makeIdentity, type Identity, type Viewer } from '../auth.js';
import { createHardeskServer, type ServeOpts } from '../serve.js';
import { readyArConfig } from './ar-config-fixture.js';

// 业务路由测试不需要创建全局账号。认证本身另由 auth.test 的真实会话覆盖。
// 同理默认三支柱已就绪：这些用例测的是别的东西；AR 与就绪闸的用例自己注入所需的存储。
export function createTestServer(opts: ServeOpts) {
  const viewer: Viewer = { id: 'test-operator', name: 'test-operator', email: 'operator@example.test', isAdmin: true };
  const identity: Identity = {
    ...makeIdentity(),
    viewer: async () => viewer,
    role: async () => 'approver',
    require: async () => viewer,
  };
  return createHardeskServer({ ...opts, identity, arConfig: opts.arConfig ?? readyArConfig() });
}
