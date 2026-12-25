import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, startServer } from '../dev.mjs';
import {
  acquireLock,
  dataStoreIdentifierOf,
  developmentCsp,
  developmentEnvironment,
  readJson,
  runtimeProfile,
  tauriConfiguration,
  worktreeIdOf,
  writeJson,
} from '../dev-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureBase = path.join(ROOT, 'target/tmp/runtime-tests');
fs.mkdirSync(fixtureBase, { recursive: true });
const fixtures = [];
/** 배포 설정과 같은 꼴(지시문별 객체)의 CSP */
const CSP = {
  'default-src': "'self'",
  'script-src': "'self'",
  'style-src': "'self' 'unsafe-inline'",
  'img-src': "'self' blob: data:",
  'connect-src': 'ipc: http://ipc.localhost',
  'object-src': "'none'",
};
const BASE = { app: { windows: [{ label: 'main', title: 'mPDF' }], security: { csp: CSP } } };
after(() => {
  for (const fixture of fixtures) fs.rmSync(fixture, { recursive: true, force: true });
});

/** 테스트 checkout 을 현재 workspace 하위에서만 만들고 테스트 후 회수합니다. */
function fixture() {
  const directory = fs.mkdtempSync(path.join(fixtureBase, 'case-'));
  fixtures.push(directory);
  fs.mkdirSync(path.join(directory, 'src-tauri'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'index.html'), '<div>fixture</div>');
  writeJson(path.join(directory, 'src-tauri/tauri.conf.json'), BASE);
  return directory;
}

test('canonical checkout identity is stable across symlinks and separate for other checkouts', () => {
  const root = fixture();
  const link = `${root}-link`;
  fs.symlinkSync(root, link);
  fixtures.push(link);
  const a = runtimeProfile(root);
  assert.deepEqual(runtimeProfile(link), a);
  assert.notEqual(runtimeProfile(fixture()).identifier, a.identifier);
  assert.match(a.worktreeId, /^[0-9a-f]{16}$/);
  assert.equal(a.identifier, `io.github.motolies.mpdf.dev.${a.worktreeId}`);
  assert.equal(a.title, `mPDF Dev · ${path.basename(root)}`);
  assert.equal(a.runtimeRoot, path.join(a.root, 'target/runtime', a.worktreeId));
  assert.equal(a.dataStoreIdentifier.length, 16);
  const env = developmentEnvironment(a, {
    CARGO_TARGET_DIR: '/shared/target',
    TAURI_CONFIG: 'old',
  });
  assert.equal(env.CARGO_TARGET_DIR, path.join(a.root, 'target/dev', a.worktreeId, 'cargo'));
  assert.equal(env.TAURI_CONFIG, undefined);
  assert.equal(env.MPDF_RUNTIME_MODE, 'development');
  assert.equal(env.MPDF_CHECKOUT_ROOT, a.root);
  assert.equal(env.MPDF_WORKTREE_ID, a.worktreeId);
  assert.equal(env.MPDF_RUNTIME_ROOT, a.runtimeRoot);
  assert.equal(env.VITE_MPDF_RUNTIME_MODE, 'development');
  assert.equal(env.VITE_MPDF_RUNTIME_TITLE, a.title);
});

// Rust 의 `ids_match_dev_runtime_script` 시험과 같은 입력·기대값입니다(한글·공백 경로의 UTF-8 해시 포함).
test('worktree ID and WebKit store ID match the Rust runtime profile', () => {
  const id = worktreeIdOf('/Users/example/git/mPDF 작업');
  assert.equal(id, '665e0c34866600c3');
  assert.deepEqual(
    dataStoreIdentifierOf(`io.github.motolies.mpdf.dev.${id}`),
    [247, 16, 114, 51, 251, 127, 194, 164, 205, 104, 87, 119, 216, 248, 1, 156],
  );
  const profile = runtimeProfile(fixture());
  assert.equal(profile.worktreeId, worktreeIdOf(profile.root));
  assert.deepEqual(profile.dataStoreIdentifier, dataStoreIdentifierOf(profile.identifier));
});

// Rust 의 canonicalize(realpath)는 디스크에 적힌 대소문자를 돌려주므로 런처도 같은 경로로 ID 를 만들어야 합니다.
test('checkout identity uses the on-disk path spelling like Rust canonicalize', (t) => {
  const root = fixture();
  const respelled = root.replace('/target/tmp/', '/TARGET/tmp/');
  if (respelled === root || !fs.existsSync(respelled)) {
    t.skip('case-sensitive file system');
    return;
  }
  assert.deepEqual(runtimeProfile(respelled), runtimeProfile(root));
  assert.equal(runtimeProfile(respelled).root, root);
});

test('duplicate launcher reports the original URL and cannot take ownership', () => {
  const profile = runtimeProfile(fixture());
  const lock = acquireLock(profile);
  try {
    lock.update('http://127.0.0.1:2345');
    assert.throws(() => acquireLock(profile), /127.0.0.1:2345/);
  } finally {
    lock.release();
  }
  acquireLock(profile).release();
});

test('occupied preferred port falls back and the Tauri config carries the bound URL', async () => {
  const a = runtimeProfile(fixture());
  const b = runtimeProfile(fixture());
  const occupied = http.createServer((_request, response) => response.end('unrelated server'));
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  writeJson(path.join(a.runtimeRoot, 'last-port.json'), port);
  writeJson(path.join(b.runtimeRoot, 'last-port.json'), port);
  const servers = [];
  try {
    const first = await startServer(a, { configFile: false, env: {} });
    servers.push(first.server);
    const other = await startServer(b, { configFile: false, env: {} });
    servers.push(other.server);
    assert.notEqual(first.url, `http://127.0.0.1:${port}`);
    assert.notEqual(first.url, other.url);
    assert.equal(first.server.config.server.host, '127.0.0.1');
    assert.equal(first.server.config.server.ws.port, undefined);
    assert.equal(first.server.config.server.ws.clientPort, undefined);
    assert.equal(first.server.config.cacheDir, path.join(a.artifactRoot, 'vite'));
    assert.equal(
      readJson(path.join(a.runtimeRoot, 'last-port.json')),
      Number(new URL(first.url).port),
    );
    await first.server.close();
    writeJson(path.join(a.runtimeRoot, 'last-port.json'), Number(new URL(other.url).port));
    const restarted = await startServer(a, { configFile: false, env: {} });
    servers.push(restarted.server);
    assert.notEqual(other.url, restarted.url);
    const config = tauriConfiguration(a, restarted.url, BASE);
    assert.equal(config.identifier, a.identifier);
    assert.equal(config.productName, 'mPDF Dev');
    assert.equal(config.build.devUrl, restarted.url);
    assert.equal(config.build.beforeDevCommand, '');
    assert.equal(config.app.windows[0].label, 'main');
    assert.equal(config.app.windows[0].title, a.title);
    const csp = config.app.security.devCsp;
    assert.equal(
      csp['connect-src'],
      `ipc: http://ipc.localhost ${restarted.url} ${restarted.url.replace('http:', 'ws:')}`,
    );
    assert.equal(csp['script-src'], "'self' 'unsafe-inline'");
    assert.ok(!JSON.stringify(csp).includes("'unsafe-eval'"));
    assert.equal(config.app.windows[0].dataStoreIdentifier, undefined);
    assert.ok(!JSON.stringify(config).includes('dataStoreIdentifier'));
    // WebKit 저장소 ID 는 새 이름(profileIdentifier)이든 옛 이름이든 Rust 쪽만 정합니다
    const stored = tauriConfiguration(a, restarted.url, {
      ...BASE,
      app: {
        ...BASE.app,
        windows: [
          { label: 'main', dataStoreIdentifier: Array(16).fill(1), profileIdentifier: Array(16).fill(2) },
        ],
      },
    });
    assert.equal(stored.app.windows[0].label, 'main');
    assert.ok(!/dataStoreIdentifier|profileIdentifier/.test(JSON.stringify(stored)));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'unrelated server');
  } finally {
    for (const server of servers) await server.close();
    await new Promise((resolve) => occupied.close(resolve));
  }
});

// 개발 CSP 는 배포 CSP 의 다른 지시문을 그대로 두고, 개발 서버 주소와 인라인 스크립트만 더합니다.
test('development CSP extends the production directive object without loosening others', () => {
  const url = 'http://127.0.0.1:4321';
  const csp = developmentCsp(CSP, url);
  for (const [name, value] of Object.entries(CSP))
    if (!['script-src', 'connect-src'].includes(name)) assert.equal(csp[name], value, name);
  assert.equal(csp['connect-src'], `ipc: http://ipc.localhost ${url} ws://127.0.0.1:4321`);
  assert.equal(csp['script-src'], "'self' 'unsafe-inline'");
  // 목록 값과 빠진 지시문도 받으며, 이미 있는 출처는 겹쳐 넣지 않습니다
  const listed = developmentCsp(
    { 'default-src': "'self'", 'connect-src': ['ipc:', url], 'script-src': ["'unsafe-inline'"] },
    url,
  );
  assert.equal(listed['connect-src'], `ipc: ${url} ws://127.0.0.1:4321`);
  assert.equal(listed['script-src'], "'unsafe-inline' 'self'");
  assert.equal(developmentCsp({}, url)['script-src'], "'self' 'unsafe-inline'");
  assert.equal(CSP['script-src'], "'self'");
  for (const invalid of [undefined, null, "default-src 'self'", []])
    assert.throws(() => developmentCsp(invalid, url), /directive object/);
});

// 실제 설정 파일(src-tauri/tauri.conf.json)로도 개발 설정을 만들 수 있어야 합니다.
test('the repository Tauri config produces a development config', () => {
  const base = readJson(path.join(ROOT, 'src-tauri/tauri.conf.json'));
  const profile = runtimeProfile(ROOT);
  const config = tauriConfiguration(profile, 'http://127.0.0.1:4321', base);
  assert.equal(config.app.windows.length, base.app.windows.length);
  assert.ok(config.app.windows.every((window) => window.title === profile.title));
  assert.match(config.app.security.devCsp['connect-src'], / ws:\/\/127\.0\.0\.1:4321$/);
  for (const [name, value] of Object.entries(base.app.security.csp))
    if (!['script-src', 'connect-src'].includes(name))
      assert.equal(config.app.security.devCsp[name], value, name);
});

test('HMR uses each bound HTTP port and delivers only its own runtime updates', async () => {
  const a = await startServer(runtimeProfile(fixture()), { configFile: false, env: {} });
  const b = await startServer(runtimeProfile(fixture()), { configFile: false, env: {} });
  const sockets = [];
  try {
    const received = [[], []];
    const connected = await Promise.all(
      [a, b].map(async (instance, index) => {
        const socket = new WebSocket(
          `${instance.url.replace('http:', 'ws:')}/?token=${instance.server.config.webSocketToken}`,
          'vite-hmr',
        );
        sockets.push(socket);
        socket.addEventListener('message', (event) => {
          const message = JSON.parse(event.data);
          if (message.type === 'custom') received[index].push(message.data);
        });
        await once(socket, 'open');
        return socket;
      }),
    );
    const updates = connected.map(
      (socket) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('HMR update timed out')), 3000);
          socket.addEventListener('message', function receive(event) {
            if (JSON.parse(event.data).type === 'custom') {
              clearTimeout(timer);
              socket.removeEventListener('message', receive);
              resolve();
            }
          });
        }),
    );
    a.server.ws.send({ type: 'custom', event: 'runtime-test', data: 'checkout-a' });
    b.server.ws.send({ type: 'custom', event: 'runtime-test', data: 'checkout-b' });
    await Promise.all(updates);
    assert.deepEqual(received, [['checkout-a'], ['checkout-b']]);
  } finally {
    for (const socket of sockets) socket.close();
    await Promise.all([a.server.close(), b.server.close()]);
  }
});

test('unsupported launcher flags fail before taking the lock', async () => {
  const profile = runtimeProfile(fixture());
  for (const args of [['--test'], ['--unknown'], ['--web', '--release'], ['--web', '--', '/tmp']])
    await assert.rejects(main(args, { root: profile.root }), /Usage: dev\.mjs/);
  await assert.rejects(main(['--direct'], { root: profile.root }), /Use pnpm dev/);
  assert.equal(fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')), false);
});

// --web 은 Tauri 를 띄우지 않고 Vite 만 올리며, 종료 신호에 서버와 잠금을 정리합니다
test('web preview serves Vite only and releases the lock on termination', async () => {
  const root = fixture();
  const profile = runtimeProfile(root);
  const helper = path.join(root, 'run-web.mjs');
  const spawnedFile = path.join(root, 'spawned');
  fs.writeFileSync(
    helper,
    `import * as fs from 'node:fs';
import {main} from ${JSON.stringify(new URL('../dev.mjs', import.meta.url).href)};
process.exitCode = await main(['--web'], {root:${JSON.stringify(root)},serverOptions:{configFile:false,env:{}},spawn:()=>{fs.writeFileSync(${JSON.stringify(spawnedFile)}, 'x'); throw new Error('spawned');}});
`,
  );
  const launcher = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  launcher.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const owner = path.join(profile.runtimeRoot, 'launcher.lock/owner.json');
    const deadline = Date.now() + 15000;
    while (!readJson(owner, {}).url && launcher.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const url = readJson(owner, {}).url;
    assert.ok(url, stderr);
    assert.equal((await fetch(url)).status, 200);
    assert.equal(fs.existsSync(spawnedFile), false);
    const exited = once(launcher, 'exit');
    launcher.kill('SIGTERM');
    await exited;
    assert.equal(fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')), false);
    await assert.rejects(fetch(url));
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
  }
});

test('a failed server start releases the launcher lock', async () => {
  const profile = runtimeProfile(fixture());
  const missing = path.join(profile.root, 'missing-vite.config.ts');
  await assert.rejects(
    main([], { root: profile.root, serverOptions: { configFile: missing, env: {} } }),
  );
  assert.equal(fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')), false);
});

// 런처는 저장소 루트에서 `pnpm tauri dev --config <개발 설정> <네이티브 인자>` 로 Tauri 를 띄웁니다.
test('launcher starts pnpm tauri dev at the checkout root with the isolated config', async () => {
  const root = fixture();
  const profile = runtimeProfile(root);
  const helper = path.join(root, 'run-spawn.mjs');
  const recordFile = path.join(root, 'spawn.json');
  fs.writeFileSync(
    helper,
    `import * as fs from 'node:fs';
import {spawn} from 'node:child_process';
import {main} from ${JSON.stringify(new URL('../dev.mjs', import.meta.url).href)};
process.exitCode = await main(['--release', '--', '--', 'sample.pdf'], {root:${JSON.stringify(root)},serverOptions:{configFile:false,env:{PATH:process.env.PATH}},spawn:(program,args,options)=>{fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({program,args,cwd:options.cwd,env:options.env,detached:options.detached})); return spawn(process.execPath,['-e',''],options);}});
`,
  );
  const launcher = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  launcher.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(launcher, 'exit');
  assert.equal(code, 0, stderr);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(record.program, 'pnpm');
  assert.deepEqual(record.args.slice(0, 3), ['tauri', 'dev', '--config']);
  assert.deepEqual(record.args.slice(4), ['--release', '--', '--', 'sample.pdf']);
  const config = JSON.parse(record.args[3]);
  assert.equal(config.identifier, profile.identifier);
  assert.equal(config.build.beforeDevCommand, '');
  assert.match(config.build.devUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(record.cwd, root);
  assert.equal(record.detached, process.platform !== 'win32');
  assert.equal(record.env.CARGO_TARGET_DIR, path.join(profile.artifactRoot, 'cargo'));
  assert.equal(record.env.MPDF_RUNTIME_ROOT, profile.runtimeRoot);
  assert.equal(fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')), false);
});

test('launcher termination reaps its child group, server and lock only', async () => {
  const root = fixture();
  const profile = runtimeProfile(root);
  const helper = path.join(root, 'run.mjs');
  const childFile = path.join(root, 'child.pid');
  fs.writeFileSync(
    helper,
    `import {spawn} from 'node:child_process';
import {main} from ${JSON.stringify(new URL('../dev.mjs', import.meta.url).href)};
process.exitCode = await main([], {root:${JSON.stringify(root)},serverOptions:{configFile:false,env:{}},spawn:(_program,_args,options)=>spawn(process.execPath,['-e',${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(childFile)}, String(process.pid)); setInterval(()=>{},1000);`)}],options)});
`,
  );
  const processUnderTest = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  processUnderTest.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const deadline = Date.now() + 15000;
    while (
      !fs.existsSync(childFile) &&
      processUnderTest.exitCode === null &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(childFile), true, stderr);
    const childPid = Number(fs.readFileSync(childFile, 'utf8'));
    const url = readJson(path.join(profile.runtimeRoot, 'launcher.lock/owner.json')).url;
    const exited = once(processUnderTest, 'exit');
    processUnderTest.kill('SIGTERM');
    const exitResult = await exited;
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
    assert.equal(
      fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')),
      false,
      `${exitResult} ${stderr} ${JSON.stringify(readJson(path.join(profile.runtimeRoot, 'launcher.lock/owner.json'), {}))}`,
    );
    await assert.rejects(fetch(url));
  } finally {
    if (processUnderTest.exitCode === null && processUnderTest.signalCode === null)
      processUnderTest.kill('SIGKILL');
  }
});

// CLI 리더가 먼저 끝나도 같은 세션에 남은 네이티브 자식이 살아 있으면 안 됩니다.
test('launcher cleans descendants when its CLI process exits first', async () => {
  const root = fixture();
  const profile = runtimeProfile(root);
  const helper = path.join(root, 'run.mjs');
  const descendantFile = path.join(root, 'descendant.pid');
  const descendantCode = `require('node:fs').writeFileSync(${JSON.stringify(descendantFile)}, String(process.pid)); setInterval(()=>{},1000);`;
  const leaderCode = `const {spawn} = require('node:child_process'); const fs=require('node:fs'); const child=spawn(process.execPath,['-e',${JSON.stringify(descendantCode)}],{stdio:'ignore'}); child.unref(); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(descendantFile)})){clearInterval(timer);process.exit(0)}},10);`;
  fs.writeFileSync(
    helper,
    `import {spawn} from 'node:child_process';
import {main} from ${JSON.stringify(new URL('../dev.mjs', import.meta.url).href)};
process.exitCode = await main([], {root:${JSON.stringify(root)},serverOptions:{configFile:false,env:{}},spawn:(_program,_args,options)=>spawn(process.execPath,['-e',${JSON.stringify(leaderCode)}],options)});
`,
  );
  const launcher = spawn(process.execPath, [helper], { stdio: ['ignore', 'pipe', 'pipe'] });
  const [code] = await once(launcher, 'exit');
  assert.equal(code, 0);
  assert.equal(fs.existsSync(path.join(profile.runtimeRoot, 'launcher.lock')), false);
  const pid = Number(fs.readFileSync(descendantFile, 'utf8'));
  let alive = true;
  for (let attempt = 0; attempt < 40 && alive; attempt++) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } catch (error) {
      if (error.code === 'ESRCH') alive = false;
      else throw error;
    }
  }
  assert.equal(alive, false);
});
