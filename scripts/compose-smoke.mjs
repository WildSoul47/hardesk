// node scripts/compose-smoke.mjs
// Set HARDESK_SMOKE_IMAGE to a local prebuilt tag to skip the build.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const project = `hardesk-smoke-${randomBytes(8).toString('hex')}`;
const prebuilt = process.env.HARDESK_SMOKE_IMAGE;
const image = prebuilt || `${project}:local`;
const admin = { email: 'smoke@example.test', name: 'Compose Smoke', password: randomBytes(24).toString('base64url') };
const workflowName = 'hello';
const title = 'Deliver the first greeting';
const instruction = 'Deliver a short greeting as a Markdown document.';
const artifactName = 'Greeting';
const artifactContent = 'Hello from the Compose worker.';
const model = 'glm-5.3-flash';
const key = 'fake-compose-smoke-key';

// Keep the OpenAI-compatible stub on the Compose network: no host sockets or bind mounts.
const modelSource = `
  import { createServer } from 'node:http';
  createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (data.model !== ${JSON.stringify(model)} ||
        req.headers.authorization !== ${JSON.stringify(`Bearer ${key}`)} ||
        !JSON.stringify(data.messages).includes(${JSON.stringify(instruction)})) {
      res.writeHead(400).end('Unexpected Pi model request');
      return;
    }
    const content = ${JSON.stringify('```hardesk-deliver\n' + JSON.stringify({ summary: 'Delivered', artifacts: [{ name: artifactName, content: artifactContent }] }) + '\n```')};
    const response = { id: 'compose-smoke', object: 'chat.completion.chunk', created: 1, model: data.model,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(response) + '\\n\\ndata: [DONE]\\n\\n');
  }).listen(4320, '0.0.0.0');
`;

// Provision the named workspace volume and use the same bootstrap path as `auth bootstrap`.
// Bypass only the TTY prompt. The encoded input contains synthetic test data, never real credentials.
const seedSource = `
  import { execFileSync } from 'node:child_process';
  import { cpSync, mkdirSync } from 'node:fs';
  import { makeIdentity } from './backend/auth.ts';
  import { resolveCfg } from './backend/config.ts';
  import { shutdownPool } from './backend/db/pg.ts';
  const admin = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
  const repo = '/workspace/main';
  mkdirSync(repo);
  cpSync('/engine/examples/first-workflow', repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('init', '-b', 'master');
  git('add', 'workflows');
  git('commit', '-m', 'Add first workflow');
  try {
    const { db } = await resolveCfg(repo);
    await makeIdentity().bootstrap(db.schema, admin);
  } finally {
    await shutdownPool();
  }
`;
const fixture = JSON.stringify(admin);

const temp = mkdtempSync(join(tmpdir(), 'hardesk-compose-smoke-'));
const override = join(temp, 'smoke.compose.json');
const composeArgs = ['compose', '--ansi', 'never', '-p', project, '-f', fileURLToPath(new URL('../docker/deploy.yml', import.meta.url)), '-f', override];
const env = {
  ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', HARDESK_IMAGE: image, HARDESK_HOST_PORT: '0',
  HARDESK_DB_PASSWORD: randomBytes(32).toString('hex'),
};
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => abort.abort(new Error(`Interrupted by ${signal}`)));
}

const exec = promisify(execFile);
async function docker(args, { cleanup = false, timeout = 120_000 } = {}) {
  try {
    return (await exec('docker', args, { env, timeout, maxBuffer: 4 * 1024 * 1024, signal: cleanup ? undefined : abort.signal })).stdout.trim();
  } catch (err) {
    throw new Error(`Docker ${args[composeArgs.length] ?? args.slice(0, 2).join(' ')} failed (${err.code ?? err.signal ?? err.name}):\n${err.stderr || err.stdout || err.message}`);
  }
}
const compose = (args, options) => docker([...composeArgs, ...args], options);
const phase = message => console.log(`[${project}] ${message}`);

let base;
let cookie;
function request(path, { data, anonymous = false } = {}) {
  return fetch(new URL(path, base), {
    method: data === undefined ? 'GET' : 'POST', redirect: 'error',
    headers: { ...(cookie && !anonymous ? { cookie } : {}), ...(data === undefined ? {} : { origin: base, 'content-type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
  });
}
async function expectOK(response) {
  if (!response.ok) throw new Error(`${new URL(response.url).pathname} → HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response;
}
// 数据面只有 tRPC 一条通道（REST 只留登录与文件合同）：查询走 GET ?input=，变更走 POST（体即入参，带同站 Origin）；
// 成功体形如 { result: { data } }，失败是非 2xx——由 expectOK 连人话一起抛出。
const unwrap = response => response.json().then(body => body.result.data);
const trpcQuery = async (procedure, input = {}) => unwrap(await expectOK(await request(`/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`)));
const trpcMutate = async (procedure, input) => unwrap(await expectOK(await request(`/trpc/${procedure}`, { data: input })));

async function waitFor(label, timeout, check) {
  const deadline = Date.now() + timeout;
  do {
    abort.signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(1000, undefined, { signal: abort.signal });
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}
async function ready() {
  const mapping = await compose(['port', 'engine', '4319']);
  assert.match(mapping, /^127\.0\.0\.1:[1-9]\d*$/, 'engine must publish only to a loopback port');
  base = `http://${mapping}`;
  // 匿名的身份查询回 401 = 路由、会话闸、数据库都已就绪（探的是数据面本身，不是静态页）
  await waitFor('the anonymous tRPC identity query to return HTTP 401', 60_000, async () => {
    const response = await request('/trpc/identityMe', { anonymous: true }).catch(() => null);
    await response?.body?.cancel();
    return response?.status === 401;
  });
}

let built = false;
let started = false;
try {
  writeFileSync(override, JSON.stringify({ services: {
    engine: { pull_policy: 'never' },
    'smoke-model': { image: '${HARDESK_IMAGE}', pull_policy: 'never', command: ['node', '--input-type=module', '--eval', modelSource] },
  } }), 'utf8');
  if (prebuilt) {
    phase(`Using local image ${image}`);
    await docker(['image', 'inspect', image]);
  } else {
    phase(`Building local image ${image}`);
    await compose(['build', 'engine'], { timeout: 900_000 });
    built = true;
  }
  phase('Starting PostgreSQL and the fake model, then provisioning the target repo and admin');
  started = true;
  await compose(['up', '-d', '--no-build', '--wait', '--wait-timeout', '75', 'engine-pg', 'smoke-model']);
  await compose(['run', '--rm', '--no-deps', '--interactive=false', '-T', 'engine', 'node', '--import', 'tsx', '--input-type=module', '--eval', seedSource, Buffer.from(fixture).toString('base64')]);

  phase('Starting the default Compose engine and checking the built frontend and session');
  await compose(['up', '-d', '--no-build']);
  await ready();
  const page = await expectOK(await request('/'));
  assert.match(page.headers.get('content-type') ?? '', /^text\/html\b/i);
  const scripts = [...(await page.text()).matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)];
  const asset = scripts.map(match => new URL(match[1], `${base}/`)).find(url => url.origin === base && url.pathname.endsWith('.js'));
  assert.ok(asset, 'index HTML must reference a same-origin JavaScript bundle');
  const js = await expectOK(await request(asset));
  assert.match(js.headers.get('content-type') ?? '', /^(?:text|application)\/javascript\b/i);
  assert.ok((await js.text()).trim(), 'JavaScript bundle must not be empty');

  const login = await expectOK(await request('/api/auth/sign-in/email', { data: { email: admin.email, password: admin.password } }));
  cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
  assert.ok(cookie, 'sign-in must set a session cookie');
  await login.body?.cancel();
  const me = await trpcQuery('identityMe');
  assert.equal(me.user.email, admin.email);
  assert.equal(me.user.isAdmin, true);
  assert.deepEqual(me.projects.default, { read: true, approve: true });

  phase('Configuring the model through Settings and waiting for the background worker to deliver through Pi');
  const provider = await trpcMutate('harnessProvidersSave', {
    // Update the example model's existing provider rather than claiming the same model twice.
    body: { name: 'zhipu', baseURL: 'http://smoke-model:4320', models: [model], apiKey: key },
  });
  assert.equal(provider.saved, true);
  assert.equal(provider.provider.keySource, 'file');
  const task = async id => (await trpcQuery('board')).find(row => row.id === id);
  async function deliver(taskTitle) {
    const { filed } = await trpcMutate('fileTask', { title: taskTitle, acceptanceCriteria: instruction, workflow: workflowName });
    assert.ok(filed, 'task filing must return its ID');
    await waitFor('task completion by the engine', 90_000, async () => {
      const row = await task(filed);
      assert.ok(!['escalated', 'awaiting_human'].includes(row?.status), 'the Compose smoke task stopped instead of completing');
      return row?.status === 'completed';
    });
    return filed;
  }
  async function verifyArtifact(filed) {
    const { artifacts } = await trpcQuery('artifacts', { id: filed });
    const artifact = artifacts.find(row => row.name === artifactName && row.kind === 'doc');
    assert.ok(artifact, 'the worker must create the named document artifact');
    assert.equal((await trpcQuery('artifact', { id: artifact.id })).content, artifactContent);
    return artifact.id;
  }
  const filed = await deliver(title);
  const artifactId = await verifyArtifact(filed);

  phase('Recreating the stack, checking persisted records, and executing another task');
  await compose(['stop', '--timeout', '20']);
  // New container writable layers make this a persistence check of the named volumes.
  await compose(['up', '-d', '--no-build', '--force-recreate']);
  await ready();
  assert.equal((await trpcQuery('identityMe')).user.id, me.user.id);
  const restored = await task(filed);
  assert.equal(restored?.title, title);
  assert.equal(restored?.status, 'completed');
  assert.equal(await verifyArtifact(filed), artifactId);
  await verifyArtifact(await deliver('Deliver after Compose recreation'));
} catch (err) {
  process.exitCode = 1;
  console.error(err);
  if (started) {
    try { console.error(await compose(['logs', '--tail', '100'], { cleanup: true, timeout: 30_000 })); }
    catch (logsError) { console.error(logsError.message); }
  }
} finally {
  try {
    if (started) {
      phase('Removing the smoke stack and its volumes');
      await compose(['down', '-v', '--remove-orphans'], { cleanup: true });
    }
    if (built) await docker(['image', 'rm', image], { cleanup: true });
  } catch (err) {
    process.exitCode = 1;
    console.error(err);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
if (!process.exitCode) phase('Passed');
