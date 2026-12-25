import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanArtifacts, processAlive } from './artifacts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 버전을 함께 올리는 JSON 매니페스트. Rust 쪽은 루트 `Cargo.toml` 의 `[workspace.package]` 와 `Cargo.lock` 입니다 */
const JSON_MANIFESTS = ['package.json', 'src-tauri/tauri.conf.json'];
const TARGET = 'aarch64-apple-darwin';
const PRODUCT = 'mPDF';
const BUNDLE_ID = 'io.github.motolies.mpdf';
const EXECUTABLE = 'mpdf';
const APP = `${PRODUCT}.app`;
const MINIMUM_MACOS = '15.0';
/** 앱이 여는 PDFium 의 저장소 안 위치(`scripts/fetch-pdfium.sh mac-arm64` 가 받습니다)와 앱 안 이름 */
const PDFIUM_DIR = 'src-tauri/libs/mac-arm64';
const PDFIUM_LIBRARY = 'libpdfium.dylib';
/** 앱에 함께 싣는 라이선스·고지 파일 (tauri.conf.json 의 bundle.resources 와 같습니다) */
const NOTICES = ['LICENSE', 'THIRD-PARTY-NOTICES.md'];
/** 개발 런처가 넣는 실행 환경과 Tauri 설정 덮어쓰기. 배포 빌드에 섞이면 개발 식별자·데이터 경로로 빌드됩니다 */
const FORBIDDEN_ENV =
  /^(?:MPDF_(?:RUNTIME_.*|CHECKOUT_ROOT|WORKTREE_ID)|VITE_MPDF_RUNTIME_.*|TAURI_CONFIG|TAURI_ENV_DEBUG)$/;

/** 릴리스 버전은 macOS 메타데이터에 그대로 기록할 정규 X.Y.Z 만 받습니다. */
export function validateVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? ''))
    throw new Error('Version must be X.Y.Z without leading zeroes or prerelease/build suffixes.');
  return version;
}

/**
 * 셸 해석 없이 명령을 실행하며 실패를 다음 단계로 넘기지 않습니다.
 * 기본은 stdout 을 돌려주고, `output: 'stderr'` 를 주면 stderr 를 돌려줍니다(`codesign --display` 는 서명 정보를 stderr 에 씁니다).
 */
function command(program, args, options = {}) {
  const { output = 'stdout', ...spawnOptions } = options;
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...spawnOptions,
  });
  if (result.error) throw new Error(`${program}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`${program} failed (${result.status}): ${(result.stderr ?? '').trim()}`);
  return (result[output] ?? '').trim();
}

/** 필요한 TOML 구획만 읽어 의존성 버전과 주석을 보존합니다. */
function section(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = new RegExp(`^\\[${escaped}\\][^\\r\\n]*\\r?\\n`, 'm').exec(text);
  if (!start) throw new Error(`Missing TOML section [${name}].`);
  const from = start.index + start[0].length;
  const next = /^\[/m.exec(text.slice(from));
  return { from, to: next ? from + next.index : text.length };
}

/** TOML 버전 필드 하나만 확인하거나 교체합니다. */
function tomlVersion(text, sectionName, version) {
  const { from, to } = section(text, sectionName);
  const body = text.slice(from, to);
  const matches = [...body.matchAll(/^version\s*=\s*"([^"]+)"/gm)];
  if (matches.length !== 1) throw new Error(`Expected one version in [${sectionName}].`);
  if (version === undefined) return matches[0][1];
  const updated = body.replace(
    /^(version\s*=\s*")[^"]+(".*)$/m,
    (_match, before, after) => `${before}${version}${after}`,
  );
  return text.slice(0, from) + updated + text.slice(to);
}

/** 워크스페이스 내부 crate 이름을 실제 매니페스트(`src-tauri`, `crates/*`)에서 얻습니다. `spikes/` 는 워크스페이스 밖입니다. */
function internalCrates(root) {
  const files = ['src-tauri/Cargo.toml'];
  for (const entry of fs.readdirSync(path.join(root, 'crates'), { withFileTypes: true }))
    if (entry.isDirectory() && fs.existsSync(path.join(root, 'crates', entry.name, 'Cargo.toml')))
      files.push(`crates/${entry.name}/Cargo.toml`);
  return files.map((file) => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const bounds = section(text, 'package');
    const name = /^name\s*=\s*"([^"]+)"/m.exec(text.slice(bounds.from, bounds.to))?.[1];
    if (!name) throw new Error(`Missing package name: ${file}`);
    return name;
  });
}

/** Cargo.lock 에서는 source 없는 내부 crate 버전만 갱신하며 외부 의존성은 그대로 둡니다. */
export function syncCargoLock(text, names, version) {
  const found = new Set();
  const result = text.replace(
    /^\[\[package\]\][\s\S]*?(?=^\[\[package\]\]|$(?![\s\S]))/gm,
    (block) => {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
      if (!names.includes(name) || /^source\s*=/m.test(block)) return block;
      if (found.has(name)) throw new Error(`Duplicate local Cargo.lock package: ${name}`);
      if ([...block.matchAll(/^version\s*=\s*"([^"]+)"/gm)].length !== 1)
        throw new Error(`Missing local Cargo.lock version: ${name}`);
      found.add(name);
      return block.replace(
        /^(version\s*=\s*")[^"]+(".*)$/m,
        (_match, before, after) => `${before}${version}${after}`,
      );
    },
  );
  for (const name of names)
    if (!found.has(name)) throw new Error(`Missing local Cargo.lock package: ${name}`);
  return result;
}

/**
 * 버전 관련 파일을 미리 전부 검증한 뒤 변경 계획을 만듭니다.
 * Rust 버전은 루트 `Cargo.toml` 의 `[workspace.package]` 하나뿐입니다. 따로 버전을 선언하는 crate 가 생기면 여기에 더합니다.
 */
export function versionUpdates(root, version) {
  validateVersion(version);
  const updates = new Map();
  for (const file of JSON_MANIFESTS) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const data = JSON.parse(text);
    validateVersion(data.version);
    const fields = [...text.matchAll(/("version"\s*:\s*")[^"]*(")/g)];
    if (fields.length !== 1) throw new Error(`Ambiguous version field: ${file}`);
    updates.set(
      file,
      text.replace(
        /("version"\s*:\s*")[^"]*(")/,
        (_match, prefix, suffix) => `${prefix}${version}${suffix}`,
      ),
    );
  }
  for (const [file, name] of [['Cargo.toml', 'workspace.package']]) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    validateVersion(tomlVersion(text, name));
    updates.set(file, tomlVersion(text, name, version));
  }
  updates.set(
    'Cargo.lock',
    syncCargoLock(
      fs.readFileSync(path.join(root, 'Cargo.lock'), 'utf8'),
      internalCrates(root),
      version,
    ),
  );
  return updates;
}

/** 태그를 만들거나 빌드하기 전에 모든 버전과 lockfile 이 일치하는지 확인합니다. */
export function checkVersions(root) {
  const version = validateVersion(
    JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
  );
  const expected = versionUpdates(root, version);
  for (const [file, content] of expected) {
    const current = fs.readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('.json')) {
      if (JSON.parse(current).version !== version) throw new Error(`Version mismatch: ${file}`);
    } else if (current !== content) throw new Error(`Version mismatch: ${file}`);
  }
  return version;
}

/**
 * 개발 환경과 배포 설정 변경을 버전 파일·커밋·태그 변경 전에 차단합니다.
 * 값은 오류에 싣지 않습니다. Vite 가 읽는 `.env*` 는 저장소 루트에만 있습니다(`*.example`·`*.sample` 은 제외).
 */
export function checkReleaseEnvironment(root, env) {
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_ENV.test(key) && (env[key] ?? '').trim())
      throw new Error(`Unset ${key} before releasing.`);
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !/^\.env(?:\..*)?$/.test(entry.name) ||
      /\.(example|sample)$/.test(entry.name)
    )
      continue;
    const content = fs.readFileSync(path.join(root, entry.name), 'utf8');
    for (const match of content.matchAll(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/gm)) {
      if (FORBIDDEN_ENV.test(match[1]))
        throw new Error(`Runtime setting in environment file: ${entry.name}`);
    }
  }
  for (const name of ['tauri.conf.json', 'tauri.macos.conf.json']) {
    const file = path.join(root, 'src-tauri', name);
    if (!fs.existsSync(file)) continue;
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      (config.identifier !== undefined && config.identifier !== BUNDLE_ID) ||
      (config.productName !== undefined && config.productName !== PRODUCT) ||
      config.app?.windows?.some(
        (window) =>
          window.dataStoreIdentifier != null ||
          window.profileIdentifier != null ||
          window.dataDirectory != null ||
          (window.title !== undefined && window.title !== PRODUCT),
      ) ||
      config.app?.appDirectoriesOverride != null
    ) {
      throw new Error(`Non-production Tauri runtime configuration: ${name}`);
    }
  }
}

/**
 * 빌드 전에 PDFium 이 `scripts/fetch-pdfium.sh` 가 고정한 판으로 받아져 있는지 확인합니다.
 * `src-tauri/libs/` 는 Git 이 추적하지 않으므로 깨끗한 작업 트리 검사로는 알 수 없습니다.
 */
export function checkPdfium(root) {
  const script = fs.readFileSync(path.join(root, 'scripts/fetch-pdfium.sh'), 'utf8');
  const expected = /^PDFIUM_VERSION="([^"]+)"\s*$/m.exec(script)?.[1];
  if (!expected) throw new Error('Cannot read PDFIUM_VERSION from scripts/fetch-pdfium.sh.');
  let stamp;
  try {
    stamp = fs.readFileSync(path.join(root, PDFIUM_DIR, '.pdfium-version'), 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (stamp !== expected)
    throw new Error(
      `PDFium ${expected} for mac-arm64 is not installed (${PDFIUM_DIR}/.pdfium-version: ${stamp ?? 'missing'}). Run scripts/fetch-pdfium.sh mac-arm64.`,
    );
  if (!fs.existsSync(path.join(root, PDFIUM_DIR, 'lib', PDFIUM_LIBRARY)))
    throw new Error(
      `Missing ${PDFIUM_DIR}/lib/${PDFIUM_LIBRARY}. Remove ${PDFIUM_DIR} and run scripts/fetch-pdfium.sh mac-arm64.`,
    );
  return expected;
}

/** 추적 파일과 추적되지 않은 일반 파일까지 확인해 태그와 다른 소스를 빌드하지 않습니다. */
function cleanHead(run, root) {
  if (run('git', ['status', '--porcelain=v1', '--untracked-files=normal'], { cwd: root }))
    throw new Error('Release requires a clean working tree (including untracked files).');
  return run('git', ['rev-parse', 'HEAD'], { cwd: root });
}

/** HEAD 의 릴리스 태그가 하나이며 annotated tag 이고 버전이 일치하는지 확인합니다. */
export function checkTag(run, root, version) {
  const tags = run('git', ['tag', '--points-at', 'HEAD'], { cwd: root })
    .split(/\r?\n/)
    .filter((tag) => /^v\d/.test(tag));
  if (tags.length !== 1 || tags[0] !== `v${version}`)
    throw new Error(`HEAD must have exactly one release tag: v${version}`);
  if (run('git', ['cat-file', '-t', `refs/tags/${tags[0]}`], { cwd: root }) !== 'tag')
    throw new Error(`${tags[0]} must be an annotated tag.`);
  return tags[0];
}

/** 공개 pin 과 키체인의 실제 서명 identity 를 대조하며 암호를 읽거나 출력하지 않습니다. */
export function checkIdentity(run, root, now = new Date()) {
  const pin = JSON.parse(
    fs.readFileSync(path.join(root, 'packaging/signing-identity.json'), 'utf8'),
  );
  if (
    pin.schemaVersion !== 1 ||
    pin.commonName !== PRODUCT ||
    !/^[A-F0-9]{40}$/.test(pin.sha1) ||
    !/^[A-F0-9]{64}$/.test(pin.sha256)
  )
    throw new Error('Invalid signing identity pin. Run signing:setup first.');
  if (!(Date.parse(pin.notAfter) > now.getTime())) throw new Error('Signing identity has expired.');
  const state = JSON.parse(
    run('swift', ['-suppress-warnings', 'scripts/signing-identity.swift', 'status', '--json'], {
      cwd: root,
    }),
  );
  if (
    state.status !== 'ready' ||
    ['commonName', 'sha1', 'sha256', 'notAfter'].some((key) => state[key] !== pin[key])
  )
    throw new Error(
      'Signing identity is missing, ambiguous, untrusted, or does not match the pin.',
    );
  return pin;
}

/** 파일을 스트림 없이 해시하고 공개 검증용 SHA-256 문자열로 돌려줍니다. */
function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 배포하는 사본마다 고지가 있어야 하는 구성 요소(PDFium 등)와 mPDF 자신의 라이선스가 있어, 앱 안의 파일이 저장소 원본과 같은지 확인합니다. */
function verifyNotices(app, root) {
  for (const name of NOTICES) {
    const bundled = path.join(app, 'Contents/Resources', name);
    if (!fs.existsSync(bundled) || sha256(bundled) !== sha256(path.join(root, name)))
      throw new Error(`Bundled ${name} is missing or differs from the repository.`);
  }
}

/**
 * 앱이 여는 PDFium 이 `Contents/Frameworks` 에 있고 그 자체로 서명 검증을 통과하는지 확인합니다.
 * 번들러가 서명하면서 내용이 바뀌므로 저장소 원본과 해시는 비교하지 않습니다.
 */
function verifyPdfium(run, app) {
  const library = path.join(app, 'Contents/Frameworks', PDFIUM_LIBRARY);
  if (!fs.existsSync(library))
    throw new Error(`Bundled ${PDFIUM_LIBRARY} is missing from Contents/Frameworks.`);
  run('/usr/bin/codesign', ['--verify', '--strict', library]);
}

/**
 * 앱 서명이 hardened runtime 이고 라이브러리 검증을 끄는 권한을 담았는지 확인합니다.
 * hardened runtime 은 Apple 서명이거나 앱과 Team ID 가 같은 라이브러리만 불러오는데, 자체 서명에는 Team ID 가 없어
 * `com.apple.security.cs.disable-library-validation` 권한(src-tauri/Entitlements.plist)이 빠지면 PDFium 을 dlopen 하지 못합니다.
 * 권한 목록은 `--xml` 로 stdout 에, CodeDirectory flags 는 stderr 에 나옵니다.
 */
function verifySigningPolicy(run, app) {
  const entitlements = run('/usr/bin/codesign', ['--display', '--entitlements', '-', '--xml', app]);
  if (
    !/<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\s*\/>/.test(
      entitlements,
    )
  )
    throw new Error(
      `The app cannot load ${PDFIUM_LIBRARY}: its signature lacks the com.apple.security.cs.disable-library-validation entitlement.`,
    );
  const details = run('/usr/bin/codesign', ['--display', '--verbose=1', app], { output: 'stderr' });
  const flags = /^CodeDirectory\b.*\bflags=0x[0-9a-f]+\(([^)]*)\)/m.exec(details)?.[1].split(',');
  if (!flags?.includes('runtime'))
    throw new Error('The app signature does not enable the hardened runtime (flags lack runtime).');
}

/** 최종 앱의 버전·아키텍처·문서 종류·실행 환경·고지·PDFium·서명(권한·hardened runtime 포함)과 내장 leaf 인증서를 검증합니다. */
export function verifyApp(run, app, expected, scratch) {
  const plist = path.join(app, 'Contents/Info.plist');
  const get = (key) => run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
  for (const key of ['CFBundleShortVersionString', 'CFBundleVersion'])
    if (get(key) !== expected.version)
      throw new Error(`${key} does not match v${expected.version}.`);
  if (get('CFBundleIdentifier') !== BUNDLE_ID) throw new Error('Unexpected bundle identifier.');
  if (get('LSMinimumSystemVersion') !== MINIMUM_MACOS)
    throw new Error('Unexpected minimum macOS version.');
  // Finder 의 "다음으로 열기" 와 Dock 에 PDF 를 놓아 열 수 있어야 합니다
  if (get('CFBundleDocumentTypes.0.LSItemContentTypes.0') !== 'com.adobe.pdf')
    throw new Error('The app does not declare PDF documents as an openable type.');
  // src-tauri/Info.plist 의 할당기 설정(큰 쪽 그림 버퍼를 빨리 돌려줌)이 병합돼 있어야 합니다
  if (get('LSEnvironment.MallocSpaceEfficient') !== '1')
    throw new Error('The app does not set LSEnvironment.MallocSpaceEfficient to 1.');
  const executable = get('CFBundleExecutable');
  if (executable !== EXECUTABLE) throw new Error('Unexpected bundle executable.');
  const binary = path.join(app, 'Contents/MacOS', executable);
  if (run('/usr/bin/lipo', ['-archs', binary]).trim() !== 'arm64')
    throw new Error('Release must contain only arm64.');
  verifyNotices(app, expected.root);
  verifyPdfium(run, app);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  verifySigningPolicy(run, app);
  const prefix = path.join(fs.mkdtempSync(path.join(scratch, 'certificate-')), 'leaf-');
  run('/usr/bin/codesign', ['--display', `--extract-certificates=${prefix}`, app]);
  const cert = `${prefix}0`;
  if (!fs.existsSync(cert) || sha256(cert).toUpperCase() !== expected.identity.sha256)
    throw new Error('Embedded signing certificate does not match the pinned identity.');
  return { binarySha256: sha256(binary), bundleVersion: expected.version };
}

/** DMG 를 읽기 전용으로 붙여 안에 든 앱까지 확인한 뒤 반드시 해제합니다. */
export function verifyDmg(run, dmg, expected, scratch, appInfo) {
  run('/usr/bin/hdiutil', ['verify', dmg]);
  const mount = path.join(scratch, 'mount');
  fs.mkdirSync(mount);
  let mounted = false;
  try {
    run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
    mounted = true;
    if (fs.readlinkSync(path.join(mount, 'Applications')) !== '/Applications')
      throw new Error('DMG must contain an Applications link.');
    const contents = verifyApp(run, path.join(mount, APP), expected, scratch);
    if (contents.binarySha256 !== appInfo.binarySha256)
      throw new Error('DMG contains a different application binary.');
  } finally {
    if (mounted) run('/usr/bin/hdiutil', ['detach', mount]);
  }
}

/** 지정 identity 로 빌드하고, Finder 를 여는 DMG 레이아웃 단계는 생략합니다. */
function buildEnvironment(env, identity, targetDir) {
  const result = {
    ...env,
    APPLE_SIGNING_IDENTITY: identity.sha1,
    CARGO_TARGET_DIR: targetDir,
    CI: 'true',
    TAURI_BUNDLER_DMG_IGNORE_CI: 'false',
  };
  for (const key of [
    'TAURI_CONFIG',
    'TAURI_ENV_DEBUG',
    'APPLE_CERTIFICATE',
    'APPLE_CERTIFICATE_PASSWORD',
    'APPLE_ID',
    'APPLE_PASSWORD',
    'APPLE_TEAM_ID',
    'APPLE_API_KEY',
    'APPLE_API_ISSUER',
    'APPLE_API_KEY_PATH',
  ])
    delete result[key];
  return result;
}

/**
 * 릴리스 잠금을 잡고 { fd, lock } 을 돌려줍니다. 잠금 파일에는 이 프로세스의 PID 를 적습니다.
 * 남은 잠금의 PID 가 끝난 프로세스면 잠금을 넘겨받고, 살아 있거나 PID 를 읽을 수 없으면(옛 빈 잠금 포함)
 * 지우지 않고 PID 와 경로를 담아 실패합니다. 잠금을 잡은 뒤에는 남은 `.staging-*` 폴더를 지웁니다:
 * staging 은 잠금 안에서만 만들므로 지금 남은 것은 끝난 실행의 찌꺼기입니다.
 */
function acquireReleaseLock(releases) {
  const lock = path.join(releases, '.release.lock');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (fd !== undefined) {
      try {
        fs.writeSync(fd, `${process.pid}\n`);
        for (const name of fs.readdirSync(releases))
          if (name.startsWith('.staging-'))
            fs.rmSync(path.join(releases, name), { recursive: true, force: true });
      } catch (error) {
        fs.closeSync(fd);
        fs.unlinkSync(lock);
        throw error;
      }
      return { fd, lock };
    }
    let text;
    try {
      text = fs.readFileSync(lock, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue; // 방금 풀렸습니다
      throw error;
    }
    const owner = /^([1-9]\d*)\n?$/.exec(text)?.[1];
    if (owner === undefined)
      throw new Error(
        `Release lock has no owner PID: ${lock}. Remove it only if no release is running.`,
      );
    if (processAlive(Number(owner)))
      throw new Error(`Another release is running (PID ${owner}): ${lock}`);
    fs.rmSync(lock, { force: true });
  }
  throw new Error(`Could not take over the release lock: ${lock}`);
}

/** 검증된 결과를 임시 폴더에서 완성한 뒤 버전 디렉터리로 한 번만 게시합니다. */
function packageMacos(ctx, info) {
  const { root, run, env } = ctx;
  const releases = path.join(root, 'release');
  fs.mkdirSync(releases, { recursive: true });
  const output = path.join(releases, info.tag);
  if (fs.existsSync(output)) throw new Error(`Release already exists: release/${info.tag}`);
  const { fd, lock } = acquireReleaseLock(releases);
  let stage;
  try {
    stage = fs.mkdtempSync(path.join(releases, `.staging-${info.tag}-`));
    const buildRoot = path.join(root, 'target');
    const bundle = path.join(buildRoot, TARGET, 'release/bundle');
    fs.rmSync(bundle, { recursive: true, force: true });
    run(
      'pnpm',
      [
        'tauri',
        'build',
        '--target',
        TARGET,
        '--bundles',
        'app,dmg',
        '--config',
        JSON.stringify({ bundle: { macOS: { signingIdentity: info.identity.sha1 } } }),
        '--',
        '--locked',
      ],
      {
        cwd: root,
        env: buildEnvironment(env, info.identity, buildRoot),
        stdio: 'inherit',
      },
    );
    const app = path.join(stage, APP);
    const dmgName = `${PRODUCT}_${info.version}_aarch64.dmg`;
    fs.cpSync(path.join(bundle, 'macos', APP), app, {
      recursive: true,
      preserveTimestamps: true,
      dereference: false,
      verbatimSymlinks: true,
      errorOnExist: true,
    });
    fs.copyFileSync(
      path.join(bundle, 'dmg', dmgName),
      path.join(stage, dmgName),
      fs.constants.COPYFILE_EXCL,
    );
    const scratchRoot = path.join(root, 'target/tmp');
    fs.mkdirSync(scratchRoot, { recursive: true });
    const scratch = fs.mkdtempSync(path.join(scratchRoot, 'release-verify-'));
    let appInfo;
    try {
      const expected = { ...info, root };
      appInfo = verifyApp(run, app, expected, scratch);
      verifyDmg(run, path.join(stage, dmgName), expected, scratch, appInfo);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    if (
      cleanHead(run, root) !== info.commit ||
      checkTag(run, root, checkVersions(root)) !== info.tag
    )
      throw new Error('Source changed during the release build.');
    const manifest = {
      schemaVersion: 1,
      product: PRODUCT,
      version: info.version,
      tag: info.tag,
      commit: info.commit,
      target: TARGET,
      bundleIdentifier: BUNDLE_ID,
      minimumSystemVersion: MINIMUM_MACOS,
      signing: info.identity,
      notarized: false,
      executableSha256: appInfo.binarySha256,
      dmgSha256: sha256(path.join(stage, dmgName)),
    };
    fs.writeFileSync(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(
      path.join(stage, 'SHA256SUMS'),
      `${manifest.dmgSha256}  ${dmgName}\n${sha256(path.join(stage, 'manifest.json'))}  manifest.json\n${appInfo.binarySha256}  ${APP}/Contents/MacOS/${EXECUTABLE}\n`,
    );
    if (fs.existsSync(output)) throw new Error(`Release already exists: release/${info.tag}`);
    fs.renameSync(stage, output);
    stage = undefined;
    return { ...info, output: path.relative(root, output) };
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

/** 릴리스 뒤 전체 정리의 기본 구현입니다. 항목 줄은 stderr 로 보내 stdout 의 JSON 결과를 지킵니다. */
function cleanReleaseArtifacts(root) {
  const { mode, deleted, deletedKB, skipped, skippedKB, failed } = cleanArtifacts({
    root,
    all: true,
    log: (line) => console.error(line),
  });
  if (failed) console.error(`Warning: ${failed} build artifact items could not be removed.`);
  return { mode, deleted, deletedKB, skipped, skippedKB, failed };
}

/** 게시를 마친 checkout 의 `target/` 을 정리합니다. 실패해도 이미 게시한 릴리스는 성공으로 두고 경고만 남깁니다. */
function cleanAfterRelease(ctx) {
  try {
    return ctx.clean(ctx.root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Warning: build artifact cleanup failed: ${message}`);
    return { error: message };
  }
}

/** 버전 변경만 커밋하고 기존 검증·태그·패키징 단계를 순서대로 재사용합니다. */
function releaseAll(ctx, requested, dryRun, keepArtifacts) {
  const version = requested === undefined ? checkVersions(ctx.root) : validateVersion(requested);
  cleanHead(ctx.run, ctx.root);
  if (ctx.platform !== 'darwin' || ctx.arch !== 'arm64')
    throw new Error('Release requires a native Apple Silicon macOS host.');
  checkIdentity(ctx.run, ctx.root, ctx.now);
  checkPdfium(ctx.root);
  const tag = `v${version}`;
  if (fs.existsSync(path.join(ctx.root, 'release', tag)))
    throw new Error(`Release already exists: release/${tag}`);
  const updates = versionUpdates(ctx.root, version);
  const changed = [...updates.keys()].filter(
    (file) => fs.readFileSync(path.join(ctx.root, file), 'utf8') !== updates.get(file),
  );
  const exists = ctx.run('git', ['tag', '--list', tag], { cwd: ctx.root }) !== '';
  if (exists) {
    if (changed.length) throw new Error(`Tag already exists: ${tag}`);
    checkTag(ctx.run, ctx.root, version);
  } else if (!changed.length) {
    const headTags = ctx.run('git', ['tag', '--points-at', 'HEAD'], { cwd: ctx.root });
    if (headTags.split(/\r?\n/).some((name) => /^v\d/.test(name)))
      throw new Error('HEAD already has a release tag.');
  }
  if (dryRun)
    return {
      action: 'all',
      version,
      tag,
      dryRun,
      files: changed,
      steps: [
        ...(changed.length ? ['prepare', 'commit'] : []),
        ...(exists ? [] : ['tag']),
        'check',
        'macos',
      ],
    };
  if (changed.length) {
    main(['prepare', version], ctx);
    ctx.run('git', ['add', '--', ...changed], { cwd: ctx.root });
    ctx.run('git', ['commit', '-m', `릴리스 버전 ${tag} 준비`], { cwd: ctx.root });
  }
  if (!exists) main(['tag'], ctx);
  main(['check'], ctx);
  return main(keepArtifacts ? ['macos', '--keep-artifacts'] : ['macos'], ctx);
}

/** 릴리스 준비·검사·로컬 태그·macOS 패키징의 공통 진입점입니다. */
export function main(args, options = {}) {
  const ctx = {
    root: ROOT,
    run: command,
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    now: new Date(),
    clean: cleanReleaseArtifacts,
    ...options,
  };
  const dryRun = args.includes('--dry-run');
  const keepArtifacts = args.includes('--keep-artifacts');
  const values = args.filter((value) => value !== '--dry-run' && value !== '--keep-artifacts');
  const [action, versionArg, ...rest] = values;
  if (
    !['prepare', 'check', 'tag', 'macos', 'all'].includes(action) ||
    rest.length ||
    (!['prepare', 'all'].includes(action) && versionArg !== undefined)
  )
    throw new Error(
      'Usage: release.mjs prepare X.Y.Z|check|tag|macos|all [X.Y.Z] [--dry-run] [--keep-artifacts]',
    );
  checkReleaseEnvironment(ctx.root, ctx.env);
  if (action === 'all') return releaseAll(ctx, versionArg, dryRun, keepArtifacts);
  if (action === 'prepare') {
    const updates = versionUpdates(ctx.root, versionArg);
    if (!dryRun) {
      cleanHead(ctx.run, ctx.root);
      for (const [file, text] of updates) fs.writeFileSync(path.join(ctx.root, file), text);
    }
    return { action, version: versionArg, dryRun, files: [...updates.keys()] };
  }
  const version = checkVersions(ctx.root);
  const commit = cleanHead(ctx.run, ctx.root);
  if (action === 'tag') {
    const tag = `v${version}`;
    const existing = ctx.run('git', ['tag', '--list', tag], { cwd: ctx.root });
    if (existing) throw new Error(`Tag already exists: ${tag}`);
    const headTags = ctx
      .run('git', ['tag', '--points-at', 'HEAD'], { cwd: ctx.root })
      .split(/\r?\n/)
      .filter((name) => /^v\d/.test(name));
    if (headTags.length) throw new Error('HEAD already has a release tag.');
    if (!dryRun)
      ctx.run(
        'git',
        ['-c', 'tag.gpgSign=false', 'tag', '-a', tag, '-m', `${PRODUCT} ${tag}`, commit],
        { cwd: ctx.root },
      );
    return { action, version, tag, commit, dryRun, pushed: false };
  }
  const tag = checkTag(ctx.run, ctx.root, version);
  if (ctx.platform !== 'darwin' || ctx.arch !== 'arm64')
    throw new Error('Release requires a native Apple Silicon macOS host.');
  const identity = checkIdentity(ctx.run, ctx.root, ctx.now);
  checkPdfium(ctx.root);
  const info = { action, version, tag, commit, identity, dryRun };
  if (action === 'check' || dryRun) return { ...info, output: `release/${tag}`, target: TARGET };
  // 정리는 게시와 릴리스 잠금 해제가 끝난 뒤에 한 번만 합니다
  const result = packageMacos(ctx, info);
  return keepArtifacts ? result : { ...result, artifacts: cleanAfterRelease(ctx) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
