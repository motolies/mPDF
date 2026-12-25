import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cargoLockBusy, checkoutScope, main, planCleanup } from '../artifacts.mjs';
import { runtimeProfile, writeJson } from '../dev-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureBase = path.join(ROOT, 'target/tmp/artifacts-tests');
fs.mkdirSync(fixtureBase, { recursive: true });
const fixtures = [];
const children = [];
const DAY = 24 * 60 * 60 * 1000;
after(() => {
  for (const child of children) if (child.exitCode === null) kill(child);
  for (const fixture of fixtures) fs.rmSync(fixture, { recursive: true, force: true });
  fs.rmSync(fixtureBase, { recursive: true, force: true });
});

/** 실제 저장소와 분리된 고정물에서만 Git 을 실행합니다. */
function git(cwd, ...args) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=Artifacts Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** 정리 도구의 기본 실행기와 같은 약속으로 명령을 실행합니다(실패하면 던집니다). */
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${program} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** `git init` 한 checkout 고정물입니다. target·node_modules·_worktrees 는 git 이 무시합니다. */
function fixture({ commit = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(fixtureBase, 'case-')));
  fixtures.push(root);
  fs.writeFileSync(path.join(root, '.gitignore'), 'target/\nnode_modules/\n_worktrees/\n');
  git(root, 'init', '-q');
  if (commit) {
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'fixture');
  }
  return root;
}

/** 고정물 밖(저장소 밖으로 보는) 폴더입니다. */
function outside() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(fixtureBase, 'outside-')));
  fixtures.push(dir);
  return dir;
}

/** 파일을 만들고 그 경로를 돌려줍니다. */
function put(root, relative, text = 'x') {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** 실제 git·du·ps 는 그대로 쓰고 시각과 출력만 바꿔 넣습니다. */
function options(root, overrides = {}) {
  const lines = [];
  return { root, now: Date.now(), log: (text) => lines.push(text), lines, ...overrides };
}

/** 결과 항목을 메인 checkout 기준 상대 경로로 찾습니다. */
function item(result, relative) {
  return result.items.find((entry) => entry.path === relative);
}

/** 이미 끝난 프로세스의 PID (자식 프로세스를 돌려 끝낸 뒤의 번호) */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  return child.pid;
}

/** 조건이 참이 될 때까지 짧게 기다립니다. */
async function waitFor(condition) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(condition(), true);
}

/** 자기 프로세스 그룹에서 돌 자식을 띄웁니다 (lockf 가 띄운 sleep 까지 함께 끝내려고). */
function background(program, args) {
  const child = spawn(program, args, { stdio: 'ignore', detached: true });
  children.push(child);
  return child;
}

/** 자식의 프로세스 그룹 전체를 끝냅니다. */
function kill(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/** 자식 프로세스 그룹을 끝내고 종료를 기다립니다. */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  kill(child);
  await exited;
}

/** 폴더 아래 모든 경로(링크는 따라가지 않음). */
function listing(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort();
}

// ①
test('git worktree remove deletes the ignored target and node_modules with the folder', () => {
  const root = fixture();
  const lane = path.join(root, '_worktrees/lane');
  git(root, 'worktree', 'add', '-q', '-b', 'lane', lane);
  put(lane, 'target/debug/.cargo-lock', '');
  put(lane, 'node_modules/pkg/index.js');
  git(root, 'worktree', 'remove', lane);
  assert.equal(fs.existsSync(lane), false);
});

// ②
test('the plan never picks runtime data, shared output, or paths outside the repository', () => {
  const root = fixture();
  const id = runtimeProfile(root).worktreeId;
  const data = put(root, `target/runtime/${id}/data.json`);
  const shared = put(root, 'target/shared/seed/lib.rlib');
  const tag = put(root, 'target/CACHEDIR.TAG');
  put(root, 'target/debug/deps/lib.rlib');
  const elsewhere = outside();
  const kept = put(elsewhere, 'keep');
  fs.mkdirSync(path.join(root, 'target/tmp'));
  fs.symlinkSync(elsewhere, path.join(root, 'target/linked'));
  fs.symlinkSync(elsewhere, path.join(root, 'target/tmp/linked'));
  const result = main(['clean', '--all'], options(root, { now: Date.now() + 4 * DAY }));
  for (const file of [data, shared, tag, kept]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.existsSync(path.join(root, 'target/debug')), false);
  assert.equal(item(result, 'target/linked').reason, 'symbolic link');
  assert.equal(item(result, 'target/tmp/linked').reason, 'symbolic link');
  assert.equal(fs.lstatSync(path.join(root, 'target/linked')).isSymbolicLink(), true);
  for (const entry of result.items)
    assert.equal(
      entry.path === 'target/shared' ||
        entry.path === 'target/CACHEDIR.TAG' ||
        entry.path.startsWith(`target/runtime/${id}`),
      false,
      entry.path,
    );
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'target')).sort(),
    ['CACHEDIR.TAG', 'linked', 'runtime', 'shared', 'tmp'].sort(),
  );
});

// ③
test('leftover folders spare work groups and registered lanes, and nothing runs without the worktree list', () => {
  const root = fixture();
  const laneA = path.join(root, '_worktrees/batch/lane-a');
  git(root, 'worktree', 'add', '-q', '-b', 'lane-a', laneA);
  const solo = path.join(root, '_worktrees/solo');
  git(root, 'worktree', 'add', '-q', '-b', 'solo', solo);
  const keptOutputs = [put(laneA, 'target/debug/x'), put(solo, 'node_modules/pkg/x')];
  put(root, '_worktrees/batch/lane-b/target/debug/x');
  put(root, '_worktrees/batch/lane-b/node_modules/pkg/x');
  const plan = put(root, '_worktrees/batch/lane-b/PLAN.md');
  put(root, '_worktrees/old/.git', 'gitdir: /missing\n');
  put(root, '_worktrees/old/target/debug/x');
  put(root, '_worktrees/done/lane-c/target/debug/x');

  // 목록을 읽지 못하거나 메인 checkout 이 첫 줄이 아니면 아무것도 지우지 않습니다
  const failing = (program, args, opts) => {
    if (program === 'git' && args[0] === 'worktree') throw new Error('git is unavailable');
    return run(program, args, opts);
  };
  assert.throws(() => main(['clean'], options(root, { run: failing })), /nothing was removed/);
  const reordered = (program, args, opts) => {
    const text = run(program, args, opts);
    return program === 'git' && args[0] === 'worktree'
      ? text.split('\n\n').reverse().join('\n\n')
      : text;
  };
  assert.throws(() => main(['clean'], options(root, { run: reordered })), /main checkout/);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/old/target')), true);

  const result = main(['clean'], options(laneA));
  for (const file of keptOutputs) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/batch/lane-b/target')), false);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/batch/lane-b/node_modules')), false);
  assert.equal(fs.existsSync(plan), true);
  assert.match(item(result, '_worktrees/batch/lane-b').reason, /PLAN\.md/);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/old/target')), false);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/old/.git')), true);
  assert.equal(fs.existsSync(path.join(root, '_worktrees/done')), false);
  assert.equal(item(result, '_worktrees/batch'), undefined);
  assert.equal(item(result, '_worktrees/solo'), undefined);
});

// ④
test('independent clones, moved worktrees and symbolic links under _worktrees are not leftover folders', () => {
  const root = fixture();
  const clone = path.join(root, '_worktrees/clone');
  git(root, 'clone', '-q', root, clone);
  const cloneOutput = put(clone, 'target/debug/x');
  const elsewhere = outside();
  const linkedOutput = put(elsewhere, 'target/debug/x');
  fs.symlinkSync(elsewhere, path.join(root, '_worktrees/link'));
  // 손으로 옮긴 워크트리는 등록 경로와 달라도 `.git` 파일이 남은 git 폴더를 가리킵니다
  git(root, 'worktree', 'add', '-q', '-b', 'lane', path.join(root, '_worktrees/lane'));
  const moved = path.join(root, '_worktrees/moved');
  fs.renameSync(path.join(root, '_worktrees/lane'), moved);
  const movedOutput = put(moved, 'target/debug/x');
  const result = main(['clean'], options(root));
  assert.equal(fs.existsSync(cloneOutput), true);
  assert.equal(fs.existsSync(linkedOutput), true);
  assert.equal(fs.existsSync(movedOutput), true);
  assert.equal(
    result.items.some((entry) => /^_worktrees\/(clone|link|moved)/.test(entry.path)),
    false,
  );
});

// ⑤
test('safe mode removes temporary output only after the age limit', () => {
  const root = fixture();
  put(root, 'target/tmp/old/x');
  const recent = main(['clean', '--dry-run'], options(root));
  assert.equal(item(recent, 'target/tmp/old').action, 'skip');
  assert.match(item(recent, 'target/tmp/old').reason, /kept for 3 days/);
  const old = main(['clean', '--dry-run'], options(root, { now: Date.now() + 4 * DAY }));
  assert.equal(item(old, 'target/tmp/old').action, 'delete');
  main(['clean'], options(root, { now: Date.now() + 4 * DAY }));
  assert.equal(fs.existsSync(path.join(root, 'target/tmp/old')), false);
});

// ⑥
test('vitest caches follow whether their process is alive', () => {
  const root = fixture();
  const dead = deadPid();
  const live = put(root, `target/tests/${process.pid}/app/x`);
  put(root, `target/tests/${dead}/app/x`);
  const named = put(root, 'target/tests/not-a-pid/x');
  const result = main(['clean'], options(root));
  assert.equal(fs.existsSync(live), true);
  assert.match(item(result, `target/tests/${process.pid}`).reason, /is running/);
  assert.equal(fs.existsSync(path.join(root, `target/tests/${dead}`)), false);
  assert.equal(fs.existsSync(named), true);
  assert.equal(item(result, 'target/tests/not-a-pid'), undefined);
});

// ⑦
test('safe mode leaves unknown names, reusable builds and spike output alone', () => {
  const root = fixture();
  const id = runtimeProfile(root).worktreeId;
  const files = [
    put(root, 'target/native-check/debug/x'),
    put(root, 'target/build.log'),
    put(root, 'target/debug/deps/x'),
    put(root, `target/dev/${id}/cargo/debug/x`),
    put(root, 'target/custom/x'),
    put(root, 'target/Frameworks/libpdfium.dylib'),
    put(root, 'spikes/print/target/debug/x'),
    put(root, 'spikes/transport/src-tauri/target/debug/x'),
  ];
  const result = main(['clean'], options(root, { now: Date.now() + 4 * DAY }));
  for (const file of files) assert.equal(fs.existsSync(file), true, file);
  assert.deepEqual(result.items, []);
});

// ⑧
test('full mode keeps runtime data, shared output and CACHEDIR.TAG, and only touches its own checkout', () => {
  const root = fixture();
  const id = runtimeProfile(root).worktreeId;
  const lane = path.join(root, '_worktrees/lane');
  git(root, 'worktree', 'add', '-q', '-b', 'lane', lane);
  const laneId = runtimeProfile(lane).worktreeId;
  const kept = [
    put(root, `target/runtime/${id}/data.json`),
    put(root, `target/runtime/${id}/webview/x`),
    put(root, 'target/runtime/0123456789abcdef/data.json'),
    put(root, 'target/shared/seed/x'),
    put(root, 'target/CACHEDIR.TAG'),
  ];
  for (const name of [
    'target/debug/deps/x',
    'target/aarch64-apple-darwin/release/x',
    'target/tmp/old/x',
    'target/build.log',
    'target/Frameworks/libpdfium.dylib',
    `target/dev/${id}/cargo/debug/x`,
    'spikes/print/target/debug/x',
  ])
    put(root, name);
  const laneDebug = put(lane, 'target/debug/x');
  const laneData = put(lane, `target/runtime/${laneId}/data.json`);
  const laneSpike = put(lane, 'spikes/print/target/debug/x');

  // tauri-build 가 기본 경로 빌드에서 만드는 target/Frameworks 는 모르는 항목(other)처럼 쉬어야 지웁니다
  const recent = main(['clean', '--all', '--dry-run'], options(root));
  assert.match(item(recent, 'target/tmp/old').reason, /modified 0 min ago/);
  assert.match(item(recent, 'target/build.log').reason, /modified/);
  assert.match(item(recent, 'target/Frameworks').reason, /modified .*kept for 60 min/);
  assert.equal(item(recent, 'target/debug').action, 'delete');
  assert.equal(item(recent, 'spikes/print/target').action, 'delete');

  // 워크트리에서 돌린 전체 모드는 그 워크트리의 target 과 스파이크 출력만 비웁니다
  main(['clean', '--all'], options(lane, { now: Date.now() + 4 * DAY }));
  assert.equal(fs.existsSync(laneDebug), false);
  assert.equal(fs.existsSync(laneSpike), false);
  assert.equal(fs.existsSync(laneData), true);
  assert.equal(fs.existsSync(path.join(root, 'target/debug')), true);
  assert.equal(fs.existsSync(path.join(root, 'spikes/print/target')), true);

  const result = main(['clean', '--all'], options(root, { now: Date.now() + 4 * DAY }));
  for (const file of kept) assert.equal(fs.existsSync(file), true, file);
  assert.equal(item(result, 'target/runtime/0123456789abcdef').action, 'keep');
  assert.equal(item(result, 'target/Frameworks').reason, 'unlisted build or log output');
  assert.deepEqual(fs.readdirSync(path.join(root, 'target')).sort(), [
    'CACHEDIR.TAG',
    'dev',
    'runtime',
    'shared',
    'tmp',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'target/dev')), []);
  assert.deepEqual(fs.readdirSync(path.join(root, `target/runtime/${id}`)).sort(), [
    'data.json',
    'webview',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'spikes/print')), []);
  assert.equal(result.failed, 0);
});

// ⑨
test('held cargo locks, running launchers and referencing processes keep items and are reported', async () => {
  const root = fixture();
  const id = runtimeProfile(root).worktreeId;
  const lock = put(root, 'target/debug/.cargo-lock', '');
  put(root, 'target/debug/deps/x');
  put(root, `target/dev/${id}/cargo/debug/x`);
  writeJson(path.join(root, `target/runtime/${id}/launcher.lock/owner.json`), {
    pid: process.pid,
  });
  put(root, 'target/native-check/debug/x');
  const holder = background('/usr/bin/lockf', ['-k', lock, 'sleep', '60']);
  await waitFor(() => cargoLockBusy(lock));
  const user = background(process.execPath, [
    '-e',
    'setTimeout(() => {}, 60000)',
    path.join(root, 'target/native-check'),
  ]);
  await waitFor(() => run('ps', ['-p', String(user.pid), '-o', 'args=']).includes('native-check'));
  const later = Date.now() + 4 * DAY;
  // 잠금 신호만 보려고 프로세스 목록을 비웁니다 (lockf 의 인자에도 잠금 파일 경로가 있습니다)
  const locked = main(
    ['clean', '--all', '--dry-run'],
    options(root, { now: later, processes: () => [] }),
  );
  assert.match(item(locked, 'target/debug').reason, /cargo lock held: \.cargo-lock/);
  const result = main(['clean', '--all'], options(root, { now: later }));
  assert.match(item(result, `target/dev/${id}`).reason, new RegExp(`launcher ${process.pid}`));
  assert.match(item(result, 'target/native-check').reason, new RegExp(`process ${user.pid}`));
  for (const name of ['debug', `dev/${id}`, 'native-check'])
    assert.equal(fs.existsSync(path.join(root, 'target', name)), true, name);
  assert.equal(fs.existsSync(lock), true);
  await stop(holder);
  await stop(user);
  const released = main(['clean', '--all'], options(root, { now: later }));
  assert.equal(item(released, 'target/debug').action, 'delete');
  assert.equal(item(released, 'target/native-check').action, 'delete');
  assert.equal(fs.existsSync(path.join(root, 'target/debug')), false);
});

// ⑩
test('the cargo lock probe never creates or removes lock files', async () => {
  const root = fixture();
  const lock = put(root, 'target/debug/.cargo-lock', '');
  const { ino } = fs.statSync(lock);
  assert.equal(cargoLockBusy(lock), false);
  assert.equal(fs.statSync(lock).ino, ino);
  const missing = path.join(root, 'target/debug/.cargo-build-lock');
  assert.equal(cargoLockBusy(missing), false);
  assert.equal(fs.existsSync(missing), false);
  const holder = background('/usr/bin/lockf', ['-k', lock, 'sleep', '60']);
  await waitFor(() => cargoLockBusy(lock));
  assert.equal(fs.statSync(lock).ino, ino);
  await stop(holder);
  assert.equal(cargoLockBusy(lock), false);
  assert.equal(fs.statSync(lock).ino, ino);
});

// ⑪
test('dry-run lists what would go without deleting anything', () => {
  const root = fixture();
  const dead = deadPid();
  put(root, 'target/debug/deps/x');
  put(root, `target/tests/${dead}/x`);
  put(root, `target/.trash-${dead}/1-debug/x`);
  put(root, '_worktrees/gone/target/debug/x');
  put(root, 'spikes/print/target/debug/x');
  const before = listing(root);
  const later = Date.now() + 4 * DAY;
  const all = main(['clean', '--all', '--dry-run'], options(root, { now: later }));
  const safe = main(['clean', '--dry-run'], options(root, { now: later }));
  assert.deepEqual(listing(root), before);
  assert.equal(all.dryRun, true);
  assert.equal(item(all, 'target/debug').action, 'delete');
  assert.equal(item(all, 'spikes/print/target').action, 'delete');
  assert.equal(item(safe, `target/tests/${dead}`).action, 'delete');
  assert.equal(item(safe, '_worktrees/gone/target').action, 'delete');
  assert.equal(item(safe, 'spikes/print/target'), undefined);
  const opts = options(root, { now: later });
  main(['clean', '--dry-run'], opts);
  assert.match(opts.lines.join('\n'), /^would delete .*_worktrees\/gone\/target/m);
  assert.match(opts.lines.at(-1), /^Would delete \d+ items/);
});

// ⑫
test('trash left by an exited cleanup is removed and a running one is kept', () => {
  const root = fixture();
  const dead = deadPid();
  put(root, `target/.trash-${dead}/1-debug/x`);
  const live = put(root, `target/.trash-${process.pid}/1-debug/x`);
  const result = main(['clean'], options(root));
  assert.equal(fs.existsSync(path.join(root, `target/.trash-${dead}`)), false);
  assert.equal(fs.existsSync(live), true);
  assert.match(item(result, `target/.trash-${process.pid}`).reason, /is running/);
});

// ⑬ 커밋이 하나도 없는 새 저장소에서도 워크트리 목록을 읽어 정리할 수 있습니다
test('a repository without commits is a valid scope', () => {
  const root = fixture({ commit: false });
  const scope = checkoutScope(run, root);
  assert.equal(scope.main, root);
  assert.deepEqual(scope.registered, [root]);
  put(root, 'target/debug/deps/x');
  const result = main(['clean', '--all', '--dry-run'], options(root));
  assert.equal(item(result, 'target/debug').action, 'delete');
});

// ⑭ 스파이크는 Cargo 워크스페이스 밖이라 각자 target 을 가지며, 전체 정리만 정해진 꼴의 cargo 출력을 지웁니다
test('full mode removes spike cargo output only in the spike layout and only when unused', async () => {
  const root = fixture();
  const kept = [
    put(root, 'spikes/print/Cargo.toml'),
    put(root, 'spikes/print/src/main.rs'),
    put(root, 'spikes/print/results/summary.json'),
    put(root, 'spikes/print/out/run.log'),
    put(root, 'spikes/transport/node_modules/pkg/x'),
    put(root, 'spikes/transport/src-tauri/src/main.rs'),
    put(root, 'spikes/nested/deep/target/debug/x'),
    put(root, 'spikes/target/debug/x'),
  ];
  put(root, 'spikes/print/target/debug/deps/x');
  put(root, 'spikes/transport/src-tauri/target/release/x');
  const saveLock = put(root, 'spikes/save/target/release/.cargo-lock', '');
  put(root, 'spikes/synth/target/release/x');
  // 링크는 따라가지 않습니다: 출력 폴더 링크는 건너뛰고, 링크인 스파이크 폴더는 훑지 않으며,
  // 링크인 src-tauri 를 거친 실제 경로는 스파이크 꼴 밖입니다
  const elsewhere = outside();
  const external = [
    put(elsewhere, 'target/debug/x'),
    put(elsewhere, 'tauri/target/debug/x'),
    put(elsewhere, 'spike/target/debug/x'),
  ];
  fs.mkdirSync(path.join(root, 'spikes/linked-output'));
  fs.symlinkSync(path.join(elsewhere, 'target'), path.join(root, 'spikes/linked-output/target'));
  fs.mkdirSync(path.join(root, 'spikes/linked-tauri'));
  fs.symlinkSync(path.join(elsewhere, 'tauri'), path.join(root, 'spikes/linked-tauri/src-tauri'));
  fs.symlinkSync(path.join(elsewhere, 'spike'), path.join(root, 'spikes/linked-folder'));

  const holder = background('/usr/bin/lockf', ['-k', saveLock, 'sleep', '60']);
  await waitFor(() => cargoLockBusy(saveLock));
  const synth = path.join(root, 'spikes/synth/target');
  const user = background(process.execPath, [
    '-e',
    'setTimeout(() => {}, 60000)',
    path.join(synth, 'release/synth-spike'),
  ]);
  await waitFor(() => run('ps', ['-p', String(user.pid), '-o', 'args=']).includes('synth-spike'));

  assert.equal(item(main(['clean'], options(root)), 'spikes/print/target'), undefined);
  const result = main(['clean', '--all'], options(root));
  assert.equal(item(result, 'spikes/print/target').reason, 'spike cargo build output');
  assert.equal(item(result, 'spikes/transport/src-tauri/target').action, 'delete');
  assert.match(item(result, 'spikes/save/target').reason, /cargo lock held: release\/\.cargo-lock/);
  assert.match(item(result, 'spikes/synth/target').reason, new RegExp(`process ${user.pid}`));
  assert.equal(item(result, 'spikes/linked-output/target').reason, 'symbolic link');
  assert.equal(item(result, 'spikes/linked-tauri/src-tauri/target').reason, 'outside the spike layout');
  assert.equal(
    result.items.some((entry) => entry.path.startsWith('spikes/linked-folder')),
    false,
  );
  for (const file of [...kept, ...external, saveLock]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.existsSync(path.join(root, 'spikes/print/target')), false);
  assert.equal(fs.existsSync(path.join(root, 'spikes/transport/src-tauri/target')), false);
  assert.equal(fs.existsSync(synth), true);
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'target')).filter((name) => name.startsWith('.trash-')),
    [],
  );
  await stop(holder);
  await stop(user);
  const released = main(['clean', '--all'], options(root));
  assert.equal(item(released, 'spikes/save/target').action, 'delete');
  assert.equal(item(released, 'spikes/synth/target').action, 'delete');
  assert.equal(fs.existsSync(path.join(root, 'spikes/save/target')), false);
  assert.equal(fs.existsSync(synth), false);
  assert.equal(released.failed, 0);
});

test('status only reads and names what each clean would skip', () => {
  const root = fixture();
  const id = runtimeProfile(root).worktreeId;
  put(root, `target/runtime/${id}/data.json`);
  put(root, 'target/debug/deps/x');
  put(root, 'target/tmp/new/x');
  put(root, 'target/Frameworks/libpdfium.dylib');
  put(root, '_worktrees/gone/target/debug/x');
  put(root, 'spikes/print/target/debug/x');
  put(root, 'spikes/transport/src-tauri/target/debug/x');
  const before = listing(root);
  const opts = options(root);
  const status = main(['status'], opts);
  assert.deepEqual(listing(root), before);
  assert.ok(status.kinds['cargo output'] > 0);
  assert.ok(status.kinds['runtime (kept)'] > 0);
  assert.ok(status.kinds.other > 0);
  assert.deepEqual(
    status.spikes.map((entry) => entry.path),
    ['spikes/print/target', 'spikes/transport/src-tauri/target'],
  );
  assert.ok(status.spikes.every((entry) => entry.kb > 0));
  assert.deepEqual(
    status.worktrees.map((entry) => entry.path),
    ['.'],
  );
  assert.deepEqual(
    status.leftovers.map((entry) => entry.path),
    ['_worktrees/gone/target', '_worktrees/gone'],
  );
  assert.match(
    status.skipped['clean --all'].find((entry) => entry.path === 'target/tmp/new').reason,
    /modified/,
  );
  const text = opts.lines.join('\n');
  assert.match(text, /Spike cargo output \(removed by clean --all\):\n +\d+ KB {2}spikes\/print\/target/);
  assert.match(text, /Leftover folders under _worktrees\//);
});

test('usage errors and the pure plan agree with the command', () => {
  const root = fixture();
  assert.throws(() => main(['remove'], options(root)), /Usage/);
  assert.throws(() => main(['status', '--all'], options(root)), /Usage/);
  put(root, 'target/debug/x');
  put(root, 'spikes/print/target/debug/x');
  const scope = checkoutScope(run, root);
  const probes = {
    now: Date.now(),
    alive: () => false,
    lockBusy: () => false,
    processes: [],
    selfPid: process.pid,
  };
  const plan = planCleanup(scope, probes, 'all');
  assert.deepEqual(
    plan.items.map((entry) => [path.relative(root, entry.path), entry.action]),
    [
      ['target/debug', 'delete'],
      ['spikes/print/target', 'delete'],
    ],
  );
  assert.deepEqual(planCleanup(scope, probes, 'safe').items, []);
});
