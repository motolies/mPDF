import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, runtimeProfile } from './dev-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 안전 정리가 임시 폴더를 오래됐다고 보는 날 수 */
export const STALE_DAYS = 3;
export const STALE_MS = STALE_DAYS * 24 * 60 * 60 * 1000;
/** 임시·모르는 항목을 다른 세션이 아직 쓰는 중이라고 보는 시간(분) */
export const IDLE_MINUTES = 60;
export const IDLE_MS = IDLE_MINUTES * 60 * 1000;
const USAGE = 'Usage: artifacts.mjs status | clean [--all] [--dry-run]';
const LOCKF = '/usr/bin/lockf';
/** lockf -n 에서 잠금 파일이 없을 때의 종료 코드(sysexits EX_UNAVAILABLE) */
const LOCK_MISSING = 69;
const CARGO_LOCKS = ['.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock'];
/** 잠금 파일을 찾을 때 내려가는 깊이: `dev/<id>/cargo/debug/.cargo-lock` 까지 닿습니다 */
const LOCK_DEPTH = 4;
/** 잠금 파일이 없는 cargo 출력 안쪽 폴더는 훑지 않습니다 */
const LOCK_SKIP = new Set(['deps', 'build', 'incremental', '.fingerprint', 'examples', 'bundle']);
/** 최근 사용을 볼 때 항목 아래로 내려가는 깊이 */
const AGE_DEPTH = 2;
/** `target/` 안에서 어느 정리도 지우지 않는 이름 */
const PROTECTED = new Set(['runtime', 'shared', 'CACHEDIR.TAG']);
/** 항목 하나하나를 따로 판정하는 `target/` 아래 묶음 폴더 */
const CONTAINERS = new Set(['dev', 'tests', 'tmp']);
/**
 * cargo 가 `target/` 바로 아래에 만드는 이름입니다.
 * `Frameworks` 는 넣지 않습니다. tauri-build 빌드 스크립트가 `bundle.macOS.frameworks`(libpdfium.dylib)를
 * 프로필 폴더의 부모(`<CARGO_TARGET_DIR>/Frameworks`)로 복사해 기본 경로로 빌드하면 `target/Frameworks` 가 생기지만,
 * cargo 잠금이 없어 사용 중 판정이 프로세스 인자뿐입니다. 그래서 모르는 항목(other)처럼 한 시간 쉬었을 때만
 * 전체 정리가 지우고, 다음 빌드가 다시 만듭니다. `--target` 빌드와 개발 런처 빌드에서는 cargo 출력 안쪽에 생깁니다.
 */
const CARGO_OUTPUT =
  /^(?:debug|release|doc|package|\.rustc_info\.json|\.future-incompat-report\.json|(?:aarch64|arm64e?|x86_64|i686|universal|wasm32)-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?)$/;
/**
 * `spikes/<이름>/` 아래에서 cargo 출력으로 보는 경로입니다. 스파이크는 Cargo 워크스페이스 밖이라 각자 target 을 가지며,
 * Tauri 스파이크는 `src-tauri/target` 에 둡니다. 전체 정리만 이 꼴의 폴더를 통째로 지웁니다.
 */
const SPIKE_OUTPUTS = [['target'], ['src-tauri', 'target']];
/** 안전 모드가 고르는 종류 — 지울 것만 명시합니다 */
const SAFE_KINDS = new Set(['trash', 'vitest', 'tmp']);
/** 안전 모드에서 오래돼야 지우는 종류 */
const STALE_KINDS = new Set(['tmp']);
/** 전체 모드에서 쉬고 있어야 지우는 종류 */
const IDLE_KINDS = new Set(['tmp', 'other']);
const DELETE_REASONS = {
  cargo: 'cargo build output',
  dev: 'dev app build output',
  spike: 'spike cargo build output',
  vitest: 'test cache of an exited process',
  tmp: 'temporary output',
  trash: 'unfinished cleanup of an exited process',
  other: 'unlisted build or log output',
  orphan: 'leftover worktree folder output',
};

/** 셸 해석 없이 명령을 실행하며 실패를 호출자에게 넘깁니다. */
function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw new Error(`${program}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`${program} failed (${result.status}): ${(result.stderr ?? '').trim()}`);
  return (result.stdout ?? '').trim();
}

/** 프로세스가 살아 있는지 봅니다. 신호를 보낼 권한이 없을 뿐(EPERM)이면 프로세스는 있는 것입니다. */
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** cargo 의 flock 을 잠금 파일을 만들거나 지우지 않고(-k -n) 시험합니다. 결과를 알 수 없으면 사용 중으로 봅니다. */
export function cargoLockBusy(file) {
  if (!fs.existsSync(LOCKF)) return false;
  const result = spawnSync(LOCKF, ['-k', '-n', '-s', '-t', '0', file, '/usr/bin/true']);
  return !(result.status === 0 || result.status === LOCK_MISSING);
}

/** 실행 중인 프로세스의 PID 와 전체 인자를 읽습니다. 읽지 못하면 사용 중 판정을 할 수 없으므로 실패합니다. */
function listProcesses(run) {
  return run('ps', ['-axww', '-o', 'pid=,args='])
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match ? [{ pid: Number(match[1]), args: match[2] }] : [];
    });
}

/** 실제 경로를 돌려주고, 없으면 undefined 로 알립니다. */
function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/** 심볼릭 링크를 따라가지 않고 폴더인지 봅니다. */
function isDir(file) {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** 심볼릭 링크를 따라가지 않고 경로가 있는지 봅니다(깨진 링크도 있는 것으로 봅니다). */
function present(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 폴더의 이름 목록입니다. 사라졌거나 읽을 수 없으면 빈 목록으로 봅니다. */
function readNames(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** child 가 parent 의 안쪽 경로인지 봅니다(같은 경로는 아님). */
function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** git 이 아는 워크트리로 메인·자기 checkout 을 확정합니다. 확정하지 못하면 아무것도 지우지 않도록 실패합니다. */
export function checkoutScope(run, root) {
  const fail = (reason) => new Error(`${reason}; nothing was removed.`);
  const self = realPath(root);
  if (!self) throw fail(`Checkout does not exist: ${root}`);
  let list;
  let common;
  try {
    list = run('git', ['worktree', 'list', '--porcelain'], { cwd: self });
    common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: self });
  } catch (error) {
    throw fail(`Cannot read the Git worktree list (${error.message})`);
  }
  const registered = list
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => {
      const listed = line.slice('worktree '.length);
      return realPath(listed) ?? path.resolve(listed);
    });
  const main = path.basename(common) === '.git' ? realPath(path.dirname(common)) : undefined;
  if (!main || registered[0] !== main)
    throw fail('The main checkout is not the first entry of the Git worktree list');
  if (!registered.includes(self)) throw fail(`This checkout is not a registered worktree: ${self}`);
  return { root: self, main, registered };
}

/** 항목과 그 아래 두 단계의 가장 늦은 수정 시각입니다. 큰 폴더를 다 훑지 않고 최근 사용을 가늠합니다. */
function lastModified(file, depth = AGE_DEPTH) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return 0;
  }
  let latest = stat.mtimeMs;
  if (depth > 0 && stat.isDirectory())
    for (const name of readNames(file))
      latest = Math.max(latest, lastModified(path.join(file, name), depth - 1));
  return latest;
}

/** 항목 안의 cargo 프로필 폴더들에 있는 잠금 파일을 찾습니다. */
function cargoLocks(dir, depth = LOCK_DEPTH) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && CARGO_LOCKS.includes(entry.name)) return [file];
    if (entry.isDirectory() && depth > 0 && !LOCK_SKIP.has(entry.name))
      return cargoLocks(file, depth - 1);
    return [];
  });
}

/** 프로세스 인자에 경로가 경계까지 그대로 들어 있는지 봅니다(`/a/tmp` 가 `/a/tmp2` 에 걸리지 않게). */
function mentions(args, dir) {
  for (let index = args.indexOf(dir); index !== -1; index = args.indexOf(dir, index + 1)) {
    const next = args[index + dir.length];
    if (next === undefined || /[\s/"':=,;]/.test(next)) return true;
  }
  return false;
}

/** 걸린 시간을 사람이 읽는 말로 줄입니다. */
function formatAge(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

/** KB 단위 크기를 사람이 읽는 단위로 바꿉니다. */
export function formatSize(kb) {
  if (kb === undefined) return '-';
  if (kb < 1024) return `${kb} KB`;
  if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)} MB`;
  return `${(kb / 1024 / 1024).toFixed(1)} GB`;
}

/** 런처 잠금의 주인이 살아 있으면 이유를 돌려줍니다. 주인을 읽을 수 없는 잠금은 막 만들어진 때만 사용 중으로 봅니다. */
function launcherBusy(lockDir, probes) {
  if (!fs.existsSync(lockDir)) return undefined;
  let pid;
  try {
    pid = Number(readJson(path.join(lockDir, 'owner.json'), {}).pid);
  } catch {
    pid = Number.NaN;
  }
  if (Number.isInteger(pid) && pid > 0)
    return probes.alive(pid) ? `launcher ${pid} is running` : undefined;
  return probes.now - lastModified(lockDir, 1) < IDLE_MS ? 'launcher lock has no owner' : undefined;
}

/** 다른 프로세스가 항목을 쓰고 있으면 그 이유를 돌려줍니다. */
function inUse(entry, probes) {
  if (entry.pid !== undefined && probes.alive(entry.pid)) return `process ${entry.pid} is running`;
  if (entry.launcher) {
    const reason = launcherBusy(entry.launcher, probes);
    if (reason) return reason;
  }
  if (!entry.noLocks)
    for (const lock of cargoLocks(entry.path))
      if (probes.lockBusy(lock))
        return `cargo lock held: ${path.relative(entry.path, lock) || path.basename(lock)}`;
  const names = [entry.path, entry.real].filter(Boolean);
  const user = probes.processes.find(
    (proc) => proc.pid !== probes.selfPid && names.some((name) => mentions(proc.args, name)),
  );
  if (user) return `used by process ${user.pid}: ${user.args.slice(0, 80)}`;
  return undefined;
}

/** 스파이크 출력의 실제 경로가 `<checkout>/spikes/<이름>/` 아래의 정해진 꼴(SPIKE_OUTPUTS)인지 봅니다. */
function spikeLayout(entry, real) {
  const parts = path.relative(path.join(entry.checkout, 'spikes'), real).split(path.sep);
  const [name, ...rest] = parts;
  const allowed =
    !parts.includes('..') &&
    !path.isAbsolute(name) &&
    name !== '' &&
    SPIKE_OUTPUTS.some(
      (shape) => shape.length === rest.length && shape.every((part, index) => rest[index] === part),
    );
  return allowed ? undefined : 'outside the spike layout';
}

/**
 * 지울 후보의 실제 경로가 정해진 꼴인지 봅니다: `<checkout>/target/<이름>` 과 묶음 폴더의 항목,
 * `<checkout>/spikes/<이름>/target`·`spikes/<이름>/src-tauri/target`, 남은 폴더의 target·node_modules.
 */
function layoutProblem(entry) {
  let stat;
  try {
    stat = fs.lstatSync(entry.path);
  } catch {
    return 'no longer exists';
  }
  if (stat.isSymbolicLink()) return 'symbolic link';
  const parent = realPath(path.dirname(entry.path));
  const real = parent && path.join(parent, path.basename(entry.path));
  if (!real) return 'cannot resolve the real path';
  if (entry.orphan)
    return path.dirname(real) === entry.orphan &&
      ['target', 'node_modules'].includes(path.basename(real))
      ? undefined
      : 'outside the leftover folder layout';
  if (entry.spike) return spikeLayout(entry, real);
  const parts = path.relative(path.join(entry.checkout, 'target'), real).split(path.sep);
  const allowed =
    !parts.includes('..') &&
    !path.isAbsolute(parts[0]) &&
    ((parts.length === 1 && parts[0] !== '' && !PROTECTED.has(parts[0])) ||
      (parts.length === 2 && CONTAINERS.has(parts[0])));
  return allowed ? undefined : 'outside the target layout';
}

/** `target/runtime` 에서 다른 경로의 앱 데이터는 남길 항목으로 알립니다. 자기 checkout 의 앱 데이터는 후보로 내지 않습니다. */
function* runtimeEntries(runtime, ownId, checkout) {
  for (const id of readNames(runtime)) {
    const dir = path.join(runtime, id);
    if (isDir(dir) && id !== ownId) yield { path: dir, kind: 'runtime-other', checkout };
  }
}

/** 묶음 폴더의 항목 하나를 종류로 나눕니다. 이름 꼴을 모르면 other 로 둡니다. */
function containerEntry(target, container, name, checkout) {
  const file = path.join(target, container, name);
  const entry = { path: file, kind: 'other', checkout };
  if (container === 'tmp') return { ...entry, kind: 'tmp' };
  if (container === 'tests' && /^[1-9]\d*$/.test(name))
    return { ...entry, kind: 'vitest', pid: Number(name) };
  if (container === 'dev' && /^[0-9a-f]{16}$/.test(name))
    return { ...entry, kind: 'dev', launcher: path.join(target, 'runtime', name, 'launcher.lock') };
  return entry;
}

/** checkout 의 `target/` 을 훑어 후보를 냅니다. 보호하는 이름은 판정 전에 구조적으로 뺍니다. */
function* targetEntries(checkout) {
  const target = path.join(checkout, 'target');
  const ownId = runtimeProfile(checkout).worktreeId;
  for (const name of readNames(target)) {
    const file = path.join(target, name);
    if (name === 'runtime') {
      if (isDir(file)) yield* runtimeEntries(file, ownId, checkout);
      continue;
    }
    if (PROTECTED.has(name)) continue;
    const trash = /^\.trash-([1-9]\d*)$/.exec(name);
    if (trash) yield { path: file, kind: 'trash', checkout, pid: Number(trash[1]) };
    else if (CONTAINERS.has(name) && isDir(file))
      for (const child of readNames(file)) yield containerEntry(target, name, child, checkout);
    else yield { path: file, kind: CARGO_OUTPUT.test(name) ? 'cargo' : 'other', checkout };
  }
}

/**
 * checkout 의 `spikes/<이름>/` 아래 cargo 출력 폴더(SPIKE_OUTPUTS)를 후보로 냅니다.
 * `spikes` 나 스파이크 폴더 자체가 심볼릭 링크면 훑지 않고, 출력 폴더가 링크면 판정에서 건너뜁니다.
 */
function* spikeEntries(checkout) {
  const spikes = path.join(checkout, 'spikes');
  if (!isDir(spikes)) return;
  for (const name of readNames(spikes)) {
    const dir = path.join(spikes, name);
    if (!isDir(dir)) continue;
    for (const shape of SPIKE_OUTPUTS) {
      const file = path.join(dir, ...shape);
      if (present(file)) yield { path: file, kind: 'spike', checkout, spike: true };
    }
  }
}

/** 후보 하나를 지울지, 왜 건너뛸지 정합니다. */
function decide(entry, mode, probes) {
  if (entry.kind === 'runtime-other')
    return { ...entry, action: 'keep', reason: 'app data of another checkout path' };
  const problem = layoutProblem(entry);
  if (problem) return { ...entry, action: 'skip', reason: problem };
  const real = path.join(realPath(path.dirname(entry.path)), path.basename(entry.path));
  const busy = inUse({ ...entry, real }, probes);
  if (busy) return { ...entry, action: 'skip', reason: busy };
  const wait =
    mode === 'safe'
      ? STALE_KINDS.has(entry.kind) && STALE_MS
      : IDLE_KINDS.has(entry.kind) && IDLE_MS;
  if (wait) {
    const age = probes.now - lastModified(entry.path);
    if (age < wait)
      return {
        ...entry,
        action: 'skip',
        reason: `modified ${formatAge(age)} ago (kept for ${formatAge(wait)})`,
      };
  }
  return { ...entry, action: 'delete', reason: DELETE_REASONS[entry.kind] };
}

/** 겉모습으로 checkout(워크트리) 폴더인지 봅니다. 아니면 레인을 담은 작업 묶음 폴더로 봅니다. */
function looksLikeCheckout(dir) {
  return ['.git', 'target', 'node_modules', 'Cargo.toml', 'package.json'].some((name) =>
    fs.existsSync(path.join(dir, name)),
  );
}

/**
 * 아직 쓰이는 저장소인지 봅니다: `.git` 이 폴더면 독립 클론이고, `.git` 파일이 가리키는 git 폴더가 남아 있으면
 * 손으로 옮긴 워크트리나 다른 저장소의 워크트리입니다. 둘 다 남은 폴더로 보지 않습니다.
 */
function hasLiveGit(dir) {
  const file = path.join(dir, '.git');
  if (isDir(file)) return true;
  try {
    const match = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'));
    return match !== null && fs.existsSync(path.resolve(dir, match[1].trim()));
  } catch {
    return false;
  }
}

/**
 * 메인 checkout 의 `_worktrees/` 아래 2단계까지에서 등록되지 않은 폴더(남은 폴더)를 찾습니다.
 * 등록된 레인을 담은 작업 묶음 폴더와 독립 클론·옮긴 워크트리·심볼릭 링크는 고르지 않습니다. 묶음은 레인 뒤에 둡니다.
 */
function leftoverFolders({ main, registered }) {
  const base = path.join(main, '_worktrees');
  const holds = (dir) => registered.some((item) => inside(dir, item));
  const candidate = (dir) =>
    isDir(dir) && !registered.includes(dir) && !holds(dir) && !hasLiveGit(dir);
  const found = [];
  if (!isDir(base)) return found;
  for (const name of readNames(base)) {
    const dir = path.join(base, name);
    if (isDir(dir) && holds(dir) && !registered.includes(dir)) {
      for (const child of readNames(dir)) {
        const lane = path.join(dir, child);
        if (candidate(lane)) found.push({ path: lane, lanes: [] });
      }
      continue;
    }
    if (!candidate(dir)) continue;
    if (looksLikeCheckout(dir)) {
      found.push({ path: dir, lanes: [] });
      continue;
    }
    const lanes = readNames(dir)
      .map((child) => path.join(dir, child))
      .filter(candidate);
    for (const lane of lanes) found.push({ path: lane, lanes: [] });
    found.push({ path: dir, lanes });
  }
  return found;
}

/** 남은 폴더마다 target·node_modules 를 후보로 내고, 다른 내용은 남긴다고 알리며, 다 비게 되면 빈 폴더 지우기를 더합니다. */
function leftoverItems(scope, probes) {
  const items = [];
  const emptied = new Set();
  for (const folder of leftoverFolders(scope)) {
    const others = [];
    let removable = true;
    for (const name of readNames(folder.path)) {
      const file = path.join(folder.path, name);
      if (folder.lanes.includes(file)) {
        if (!emptied.has(file)) removable = false;
      } else if (['target', 'node_modules'].includes(name)) {
        const entry = { path: file, kind: 'orphan', orphan: folder.path };
        const item = decide({ ...entry, noLocks: name === 'node_modules' }, 'safe', probes);
        items.push(item);
        if (item.action !== 'delete') removable = false;
      } else others.push(name);
    }
    if (others.length)
      items.push({
        path: folder.path,
        kind: 'leftover',
        action: 'keep',
        reason: `not registered; other files left: ${others.slice(0, 5).join(', ')}${others.length > 5 ? ', …' : ''}`,
      });
    else if (removable) {
      emptied.add(folder.path);
      items.push({
        path: folder.path,
        kind: 'leftover',
        action: 'delete',
        rmdir: true,
        reason: 'empty leftover folder',
      });
    }
  }
  return items;
}

/** 지울 것과 건너뛸 것을 정합니다. 파일 시스템은 읽기만 하고 프로세스·잠금·시각은 probes 로 받습니다. */
export function planCleanup(scope, probes, mode) {
  const items = [];
  const seen = new Set();
  const add = (entry, entryMode) => {
    if (seen.has(entry.path)) return;
    seen.add(entry.path);
    items.push(decide(entry, entryMode, probes));
  };
  if (mode === 'all') {
    for (const entry of targetEntries(scope.root)) add(entry, 'all');
    for (const entry of spikeEntries(scope.root)) add(entry, 'all');
  }
  for (const checkout of new Set([scope.main, scope.root]))
    for (const entry of targetEntries(checkout)) if (SAFE_KINDS.has(entry.kind)) add(entry, 'safe');
  items.push(...leftoverItems(scope, probes));
  return { mode, scope, items };
}

/** 지우기 전에 `du -sk` 로 크기를 잽니다. 재지 못한 항목은 크기를 비워 둡니다. */
function measure(items, run) {
  for (const item of items) {
    if (item.action === 'keep' || item.rmdir) continue;
    try {
      item.kb = Number(run('du', ['-sk', item.path]).split(/\s/)[0]);
    } catch {
      item.kb = undefined;
    }
  }
}

/** 항목 한 줄: 동작, 크기, 메인 checkout 기준 상대 경로, 이유. */
function line(scope, action, item) {
  const where = path.relative(scope.main, item.path) || '.';
  const size = item.rmdir || item.action === 'keep' ? '' : formatSize(item.kb);
  return `${action.padEnd(12)} ${size.padStart(9)}  ${where}  ${item.reason}`;
}

/**
 * 계획을 실행합니다. `target/` 안의 항목과 스파이크 출력은 `target/.trash-<pid>/` 로 옮긴 뒤 지워 중단돼도
 * 다음 실행이 치우게 하고, 남은 폴더의 산출물은 그 자리에서 지웁니다. 실패한 항목은 failed 로 바꾸고 다음 항목을 계속합니다.
 */
function execute(plan, ctx) {
  const trashes = new Map();
  for (const item of plan.items) {
    if (item.action !== 'delete') continue;
    try {
      if (item.rmdir) fs.rmdirSync(item.path);
      else {
        const problem = layoutProblem(item);
        if (problem) throw new Error(problem);
        if (item.orphan || item.kind === 'trash')
          fs.rmSync(item.path, { recursive: true, force: true });
        else {
          const trash = path.join(item.checkout, 'target', `.trash-${ctx.pid}`);
          fs.mkdirSync(trash, { recursive: true });
          const count = (trashes.get(trash) ?? 0) + 1;
          trashes.set(trash, count);
          fs.renameSync(item.path, path.join(trash, `${count}-${path.basename(item.path)}`));
        }
      }
      ctx.log(line(plan.scope, 'delete', item));
    } catch (error) {
      item.action = 'failed';
      item.reason = error.message;
      ctx.log(line(plan.scope, 'failed', item));
    }
  }
  for (const trash of trashes.keys()) {
    try {
      fs.rmSync(trash, { recursive: true, force: true });
    } catch (error) {
      const item = { path: trash, action: 'failed', reason: error.message };
      plan.items.push(item);
      ctx.log(line(plan.scope, 'failed', item));
    }
  }
}

/** 기본값을 채운 실행 문맥입니다. 테스트는 root·run·now·프로세스 판정·잠금 시험·프로세스 목록·출력을 바꿔 넣습니다. */
function context(options) {
  const run = options.run ?? command;
  const ctx = {
    root: ROOT,
    run,
    now: Date.now(),
    alive: processAlive,
    lockBusy: cargoLockBusy,
    processes: () => listProcesses(run),
    log: (text) => console.log(text),
    pid: process.pid,
    ...options,
  };
  return { ...ctx, now: ctx.now instanceof Date ? ctx.now.getTime() : ctx.now };
}

/** 계획에 필요한 범위와 조회 결과를 한 번에 모읍니다. */
function inspect(ctx) {
  const scope = checkoutScope(ctx.run, ctx.root);
  const probes = {
    now: ctx.now,
    alive: ctx.alive,
    lockBusy: ctx.lockBusy,
    processes: ctx.processes(),
    selfPid: ctx.pid,
  };
  return { scope, probes };
}

/** 합계를 KB 로 더합니다. */
function total(items) {
  return items.reduce((sum, item) => sum + (item.kb ?? 0), 0);
}

/** 안전 모드(기본) 또는 전체 모드(`all`)로 산출물을 정리하고 요약을 돌려줍니다. */
export function cleanArtifacts(options = {}) {
  const ctx = context(options);
  const { scope, probes } = inspect(ctx);
  const plan = planCleanup(scope, probes, ctx.all ? 'all' : 'safe');
  measure(plan.items, ctx.run);
  if (ctx.dryRun)
    for (const item of plan.items)
      ctx.log(line(scope, item.action === 'delete' ? 'would delete' : item.action, item));
  else {
    for (const item of plan.items)
      if (item.action !== 'delete') ctx.log(line(scope, item.action, item));
    execute(plan, ctx);
  }
  const deleted = plan.items.filter((item) => item.action === 'delete');
  const skipped = plan.items.filter((item) => item.action === 'skip');
  const failed = plan.items.filter((item) => item.action === 'failed');
  ctx.log(
    `${ctx.dryRun ? 'Would delete' : 'Deleted'} ${deleted.length} items (${formatSize(total(deleted))}); skipped ${skipped.length} (${formatSize(total(skipped))})${failed.length ? `; failed ${failed.length}` : ''}.`,
  );
  return {
    mode: plan.mode,
    dryRun: Boolean(ctx.dryRun),
    deleted: deleted.length,
    deletedKB: total(deleted),
    skipped: skipped.length,
    skippedKB: total(skipped),
    failed: failed.length,
    items: plan.items.map(({ path: file, action, reason, kb }) => ({
      path: path.relative(scope.main, file) || '.',
      action,
      reason,
      kb,
    })),
  };
}

/** 상태 표의 종류 이름입니다. */
function statusKind(name) {
  if (name === 'runtime') return 'runtime (kept)';
  if (name === 'shared') return 'shared (kept)';
  if (name.startsWith('.trash-')) return 'trash';
  if (CONTAINERS.has(name)) return name;
  return CARGO_OUTPUT.test(name) ? 'cargo output' : 'other';
}

/**
 * 읽기만 합니다: 자기 `target/` 의 종류별 크기, 스파이크 cargo 출력의 크기, 워크트리별 크기, 남은 폴더,
 * 두 정리가 건너뛸 항목과 이유를 보여 줍니다.
 */
export function artifactStatus(options = {}) {
  const ctx = context(options);
  const { scope, probes } = inspect(ctx);
  const du = (file) => {
    if (!fs.existsSync(file)) return undefined;
    try {
      return Number(ctx.run('du', ['-sk', file]).split(/\s/)[0]);
    } catch {
      return undefined;
    }
  };
  const kinds = {};
  for (const name of readNames(path.join(scope.root, 'target'))) {
    if (name === 'CACHEDIR.TAG') continue;
    const kind = statusKind(name);
    kinds[kind] = (kinds[kind] ?? 0) + (du(path.join(scope.root, 'target', name)) ?? 0);
  }
  const where = (file) => path.relative(scope.main, file) || '.';
  const spikes = [...spikeEntries(scope.root)].map((entry) => ({
    path: where(entry.path),
    kb: du(entry.path),
  }));
  const worktrees = scope.registered.map((dir) => ({
    path: path.relative(scope.main, dir) || '.',
    target: du(path.join(dir, 'target')),
    nodeModules: du(path.join(dir, 'node_modules')),
  }));
  const plans = { clean: planCleanup(scope, probes, 'safe') };
  plans['clean --all'] = planCleanup(scope, probes, 'all');
  const leftovers = plans.clean.items.filter(
    (item) => item.kind === 'orphan' || item.kind === 'leftover',
  );
  measure(leftovers, ctx.run);
  ctx.log(`target/ of ${where(scope.root)}:`);
  for (const [kind, kb] of Object.entries(kinds))
    ctx.log(`  ${kind.padEnd(16)} ${formatSize(kb).padStart(9)}`);
  ctx.log('Spike cargo output (removed by clean --all):');
  if (!spikes.length) ctx.log('  (none)');
  for (const item of spikes) ctx.log(`  ${formatSize(item.kb).padStart(9)}  ${item.path}`);
  ctx.log('Registered worktrees (target, node_modules):');
  for (const item of worktrees)
    ctx.log(
      `  ${formatSize(item.target).padStart(9)} ${formatSize(item.nodeModules).padStart(9)}  ${item.path}`,
    );
  ctx.log('Leftover folders under _worktrees/:');
  if (!leftovers.length) ctx.log('  (none)');
  for (const item of leftovers) ctx.log(`  ${line(scope, item.action, item)}`);
  const skipped = {};
  for (const [name, plan] of Object.entries(plans)) {
    skipped[name] = plan.items.filter((item) => item.action === 'skip' || item.action === 'keep');
    ctx.log(`Skipped by ${name}:`);
    if (!skipped[name].length) ctx.log('  (none)');
    for (const item of skipped[name]) ctx.log(`  ${where(item.path)}  ${item.reason}`);
  }
  return {
    checkout: where(scope.root),
    kinds,
    spikes,
    worktrees,
    leftovers: leftovers.map((item) => ({
      path: where(item.path),
      action: item.action,
      kb: item.kb,
    })),
    skipped: Object.fromEntries(
      Object.entries(skipped).map(([name, items]) => [
        name,
        items.map((item) => ({ path: where(item.path), reason: item.reason })),
      ]),
    ),
  };
}

/** `status | clean [--all] [--dry-run]` 의 진입점입니다. 테스트는 options 로 의존성을 바꿔 넣습니다. */
export function main(args, options = {}) {
  const all = args.includes('--all');
  const dryRun = args.includes('--dry-run');
  const [action, ...rest] = args.filter((value) => value !== '--all' && value !== '--dry-run');
  if (action === 'status' && !all && !dryRun && !rest.length) return artifactStatus(options);
  if (action === 'clean' && !rest.length) return cleanArtifacts({ ...options, all, dryRun });
  throw new Error(USAGE);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = main(process.argv.slice(2));
    if (result.failed) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
