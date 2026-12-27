import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanArtifacts, processAlive } from './artifacts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 버전을 함께 올리는 JSON 매니페스트. Rust 쪽은 루트 `Cargo.toml` 의 `[workspace.package]` 와 `Cargo.lock` 입니다 */
const JSON_MANIFESTS = ['package.json', 'src-tauri/tauri.conf.json'];
const TARGET = 'aarch64-apple-darwin';
const MASTER = 'refs/heads/master';
const PRODUCT = 'mPDF';
const BUNDLE_ID = 'io.github.motolies.mpdf';
const EXECUTABLE = 'mpdf';
const APP = `${PRODUCT}.app`;
/** 여러 앱이 함께 쓰는 통일 코드 서명 인증서의 CN 입니다. scripts/signing-identity.swift 의 commonName 과 같아야 합니다 */
const SIGNING_NAME = 'motolies';
/** 게시를 끝까지 확인한 뒤 릴리스 폴더에 남기는 기록 */
const PUBLISH_RECORD = 'published.json';
/** 설치된 앱이 업데이트를 찾는 GitHub Releases 주소 */
const RELEASES_URL = 'https://github.com/motolies/mPDF/releases';
/** 최신 릴리스에서 앱이 읽는 업데이트 안내 파일 */
const UPDATE_MANIFEST = 'latest.json';
/** 앱이 업데이트할 때 내려받는 묶음 */
const UPDATE_ARCHIVE = `${APP}.tar.gz`;
const MINIMUM_MACOS = '15.0';
/** 앱이 여는 PDFium 의 저장소 안 위치(`scripts/fetch-pdfium.sh mac-arm64` 가 받습니다)와 앱 안 이름 */
const PDFIUM_DIR = 'src-tauri/libs/mac-arm64';
const PDFIUM_LIBRARY = 'libpdfium.dylib';
/** 앱에 함께 싣는 라이선스·고지 파일 (tauri.conf.json 의 bundle.resources 와 같습니다) */
const NOTICES = ['LICENSE', 'THIRD-PARTY-NOTICES.md'];
/**
 * 개발 런처가 넣는 실행 환경과 Tauri 설정 덮어쓰기입니다. 배포 빌드에 섞이면 개발 식별자·데이터 경로로 빌드됩니다.
 * 인앱 업데이터 설정도 셸에서 받지 않습니다. `MPDF_BUILD_UPDATER` 는 `buildEnvironment` 가 정하고, `MPDF_UPDATER_ENDPOINT` 는 시험용 주소입니다.
 * 컴파일러 플래그(`RUSTFLAGS`·`CARGO_ENCODED_RUSTFLAGS`)도 `buildEnvironment` 가 정하므로 셸의 값과 섞지 않습니다.
 */
const FORBIDDEN_ENV =
  /^(?:MPDF_(?:RUNTIME_.*|CHECKOUT_ROOT|WORKTREE_ID|BUILD_UPDATER|UPDATER_ENDPOINT)|VITE_MPDF_RUNTIME_.*|TAURI_CONFIG|TAURI_ENV_DEBUG|RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS)$/;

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

/** 워크스페이스 버전을 상속하는 crate 이름을 실제 매니페스트(`src-tauri`, `crates/*`)에서 얻습니다. `spikes/` 는 워크스페이스 밖입니다. */
function internalCrates(root) {
  const files = ['src-tauri/Cargo.toml'];
  for (const entry of fs.readdirSync(path.join(root, 'crates'), { withFileTypes: true }))
    if (entry.isDirectory() && fs.existsSync(path.join(root, 'crates', entry.name, 'Cargo.toml')))
      files.push(`crates/${entry.name}/Cargo.toml`);
  return files.flatMap((file) => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const bounds = section(text, 'package');
    const pkg = text.slice(bounds.from, bounds.to);
    if (!/^version\.workspace\s*=\s*true\b/m.test(pkg)) return [];
    const name = /^name\s*=\s*"([^"]+)"/m.exec(pkg)?.[1];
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
    pin.commonName !== SIGNING_NAME ||
    !/^[A-F0-9]{40}$/.test(pin.sha1) ||
    !/^[A-F0-9]{64}$/.test(pin.sha256)
  )
    throw new Error(
      `Invalid signing identity pin: packaging/signing-identity.json must describe ${SIGNING_NAME}.`,
    );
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

/** 빌드한 사람의 홈 폴더입니다. 셸의 HOME 을 먼저 보고 없으면 계정 정보에서 얻습니다. */
function homeDirectory(env) {
  return env.HOME || os.homedir();
}

/** 실행 파일에 빌드한 사람의 홈이나 저장소 경로가 남지 않았는지 봅니다. 경로 자체는 오류에 싣지 않습니다. */
function verifyNoLocalPaths(binary, { home, root }) {
  const content = fs.readFileSync(binary);
  for (const [name, directory] of [
    ['home directory', home],
    ['repository', root],
  ])
    if (content.includes(directory))
      throw new Error(`The app executable contains the local ${name} path of the build machine.`);
}

/** 최종 앱의 버전·아키텍처·로컬 경로·문서 종류·실행 환경·고지·PDFium·서명(권한·hardened runtime 포함)과 내장 leaf 인증서를 검증합니다. */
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
  verifyNoLocalPaths(binary, expected);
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

/** 빌드·검증용 사본만 Finder의 열기 후보에서 빼고, 실패해도 마운트 해제와 정리를 계속합니다. */
function unregisterApp(run, app) {
  try {
    if (!fs.existsSync(app) || fs.realpathSync(app) !== app) return;
    const tool =
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    run(tool, ['-u', app]);
  } catch (error) {
    // 아직 등록되지 않은 사본은 kLSApplicationNotFoundErr를 반환합니다.
    if (/\bscan .*: -10814\b/.test(error.message)) return;
    console.error(`Warning: could not unregister ${app}: ${error.message}`);
  }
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
    if (mounted) {
      unregisterApp(run, path.join(mount, APP));
      run('/usr/bin/hdiutil', ['detach', mount]);
    }
  }
}

/**
 * 검증을 마친 앱을 업데이트용으로 묶습니다. 확장 속성은 `._` 부속 파일로 들어가 풀 때 서명을 깰 수 있어 빼고,
 * 공개하는 파일이라 빌드한 사람의 계정 이름도 넣지 않습니다.
 */
function createUpdaterArchive(run, app, archive) {
  run('/usr/bin/tar', [
    '--no-mac-metadata',
    '--no-xattrs',
    '--no-acls',
    '--numeric-owner',
    '-czf',
    archive,
    '-C',
    path.dirname(app),
    path.basename(app),
  ]);
}

/** 묶음을 앱의 업데이터처럼 다시 풀어, 안의 앱이 DMG 의 앱과 같은 검사를 통과하고 실행 파일도 같은지 확인합니다. */
export function verifyUpdaterArchive(run, archive, expected, scratch, appInfo) {
  const directory = path.join(scratch, 'updater');
  fs.mkdirSync(directory);
  run('/usr/bin/tar', ['-xzf', archive, '-C', directory]);
  if (fs.readdirSync(directory).join() !== APP)
    throw new Error(`Updater archive must contain only ${APP}.`);
  const contents = verifyApp(run, path.join(directory, APP), expected, scratch);
  if (contents.binarySha256 !== appInfo.binarySha256)
    throw new Error('Updater archive contains a different application binary.');
}

/**
 * 패닉 위치 문자열 등에 남는 빌드한 컴퓨터의 경로를 고정된 접두로 바꾸는 rustc 플래그입니다.
 * 접두가 겹치면 rustc 는 마지막에 준 치환을 쓰므로, 더 구체적인(긴) 경로를 뒤에 둡니다.
 */
function remapFlags(env, root) {
  const home = homeDirectory(env);
  return [
    [home, '/home'],
    [env.CARGO_HOME || path.join(home, '.cargo'), '/cargo'],
    [root, '/mpdf'],
  ]
    .sort(([a], [b]) => a.length - b.length)
    .map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
}

/**
 * 지정 identity 로 빌드하고, Finder 를 여는 DMG 레이아웃 단계는 생략합니다. 인앱 업데이터는 이 빌드에서만 켭니다.
 * 경로에 공백이 있어도 되도록 rustc 플래그는 0x1f 로 구분하는 `CARGO_ENCODED_RUSTFLAGS` 로 넘깁니다.
 */
export function buildEnvironment(env, identity, targetDir, root) {
  const result = {
    ...env,
    MPDF_BUILD_UPDATER: '1',
    APPLE_SIGNING_IDENTITY: identity.sha1,
    CARGO_TARGET_DIR: targetDir,
    CARGO_ENCODED_RUSTFLAGS: remapFlags(env, root).join('\x1f'),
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
  const buildRoot = path.join(root, 'target');
  const bundle = path.join(buildRoot, TARGET, 'release/bundle');
  const app = path.join(bundle, 'macos', APP);
  let stage;
  try {
    stage = fs.mkdtempSync(path.join(releases, `.staging-${info.tag}-`));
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
        env: buildEnvironment(env, info.identity, buildRoot, root),
        stdio: 'inherit',
      },
    );
    const dmgName = `${PRODUCT}_${info.version}_aarch64.dmg`;
    fs.copyFileSync(
      path.join(bundle, 'dmg', dmgName),
      path.join(stage, dmgName),
      fs.constants.COPYFILE_EXCL,
    );
    const archive = path.join(stage, UPDATE_ARCHIVE);
    const scratchRoot = path.join(root, 'target/tmp');
    fs.mkdirSync(scratchRoot, { recursive: true });
    const scratch = fs.mkdtempSync(path.join(scratchRoot, 'release-verify-'));
    let appInfo;
    try {
      const expected = { ...info, root, home: homeDirectory(env) };
      appInfo = verifyApp(run, app, expected, scratch);
      verifyDmg(run, path.join(stage, dmgName), expected, scratch, appInfo);
      createUpdaterArchive(run, app, archive);
      verifyUpdaterArchive(run, archive, expected, scratch, appInfo);
    } finally {
      unregisterApp(run, path.join(scratch, 'updater', APP));
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    if (
      cleanHead(run, root) !== info.commit ||
      checkTag(run, root, checkVersions(root)) !== info.tag
    )
      throw new Error('Source changed during the release build.');
    const archiveSha256 = sha256(archive);
    const latest = {
      schemaVersion: 1,
      version: info.version,
      notes: releaseNotes(ctx, info),
      pub_date: ctx.now.toISOString(),
      platforms: {
        'darwin-aarch64': {
          url: `${RELEASES_URL}/download/${info.tag}/${UPDATE_ARCHIVE}`,
          sha256: archiveSha256,
          size: fs.statSync(archive).size,
        },
      },
    };
    fs.writeFileSync(path.join(stage, UPDATE_MANIFEST), `${JSON.stringify(latest, null, 2)}\n`);
    const manifest = {
      schemaVersion: 2,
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
      updater: { archive: UPDATE_ARCHIVE, archiveSha256 },
    };
    fs.writeFileSync(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const sums = [dmgName, UPDATE_ARCHIVE, UPDATE_MANIFEST, 'manifest.json'].map(
      (name) => `${sha256(path.join(stage, name))}  ${name}\n`,
    );
    fs.writeFileSync(path.join(stage, 'SHA256SUMS'), sums.join(''));
    if (fs.existsSync(output)) throw new Error(`Release already exists: release/${info.tag}`);
    fs.renameSync(stage, output);
    stage = undefined;
    return { ...info, output: path.relative(root, output) };
  } finally {
    unregisterApp(run, app);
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

/** 폴더의 최상위 일반 파일 이름입니다. 게시 기록과 Finder 가 만드는 점 파일(.DS_Store 등)은 올리지 않습니다. */
function releaseFileNames(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name !== PUBLISH_RECORD,
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * 로컬 릴리스 폴더가 이 커밋의 검증된 결과 그대로인지 확인하고 올릴 파일의 이름·크기·해시를 돌려줍니다.
 * SHA256SUMS 에 없는 파일은 패키징이 만든 것이 아니므로 공개 저장소에 올리지 않고 중단합니다.
 */
function checkReleaseFolder(root, info) {
  const relative = `release/${info.tag}`;
  const directory = path.join(root, relative);
  if (!fs.existsSync(directory))
    throw new Error(`Missing ${relative}. Run pnpm release:macos first.`);
  const files = releaseFileNames(directory).map((name) => {
    const file = path.join(directory, name);
    return { name, size: fs.statSync(file).size, sha256: sha256(file) };
  });
  for (const name of ['SHA256SUMS', 'manifest.json'])
    if (!files.some((file) => file.name === name)) throw new Error(`Missing ${relative}/${name}.`);
  const sums = fs.readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8').trim();
  const listed = new Map();
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
    if (!match) throw new Error(`Malformed line in ${relative}/SHA256SUMS.`);
    // 앱 번들 안의 파일은 올리지 않으므로 최상위 파일만 대조합니다
    if (!match[2].includes('/')) listed.set(match[2], match[1]);
  }
  for (const [name, hash] of listed)
    if (files.find((file) => file.name === name)?.sha256 !== hash)
      throw new Error(`${relative}/${name} is missing or does not match SHA256SUMS.`);
  for (const { name } of files)
    if (name !== 'SHA256SUMS' && !listed.has(name))
      throw new Error(`${relative}/${name} is not listed in SHA256SUMS.`);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  for (const key of ['commit', 'tag', 'version'])
    if (manifest[key] !== info[key])
      throw new Error(`${relative}/manifest.json ${key} does not match HEAD.`);
  return { relative, files };
}

/** origin 주소(https·ssh)에서 GitHub 의 owner/repo 를 얻습니다. 주소에 인증 정보가 있을 수 있어 오류에 싣지 않습니다. */
export function githubRepository(url) {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url,
    );
  if (!match) throw new Error('origin must be a github.com repository.');
  return `${match[1]}/${match[2]}`;
}

/** 로컬 ref 를 바꾸지 않고 원격 master·태그를 읽어, 빨리 감기로 올릴 수 있고 태그가 어긋나지 않았는지 확인합니다. */
function readRemoteRefs(ctx, info) {
  const git = (...args) => ctx.run('git', args, { cwd: ctx.root });
  const tagRef = `refs/tags/${info.tag}`;
  const refs = new Map(
    git('ls-remote', 'origin', MASTER, tagRef)
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split('\t').reverse()),
  );
  const master = refs.get(MASTER);
  if (master && master !== info.commit) {
    try {
      git('merge-base', '--is-ancestor', master, info.commit);
    } catch (cause) {
      throw new Error(
        `origin/master (${master}) is not an ancestor of HEAD or is not available locally.`,
        { cause },
      );
    }
  }
  const tag = refs.get(tagRef);
  if (tag && tag !== git('rev-parse', tagRef))
    throw new Error(`Remote tag ${info.tag} points to a different object.`);
  return { master, tag };
}

/** 릴리스 상태를 읽습니다. "없음" 이라는 답만 undefined 로 보고, 통신 실패 등 다른 오류는 그대로 올립니다. */
function readRelease(ctx, repository, tag) {
  try {
    return JSON.parse(
      ctx.run(
        'gh',
        [
          'release',
          'view',
          tag,
          '--repo',
          repository,
          '--json',
          'isDraft,tagName,url,publishedAt,assets',
        ],
        { cwd: ctx.root },
      ),
    );
  } catch (error) {
    if (/release not found/.test(error.message)) return undefined;
    throw error;
  }
}

/** 원격 자산이 업로드를 마쳤고 로컬 파일과 크기·해시가 같은지 봅니다. */
function sameAsset(asset, file) {
  return (
    asset?.state === 'uploaded' &&
    asset.size === file.size &&
    asset.digest === `sha256:${file.sha256}`
  );
}

/** 원격 자산이 로컬 파일과 다른 이름을 돌려줍니다. 로컬에 없는 원격 자산도 다른 것으로 봅니다. */
function differingAssets(release, files) {
  const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
  return [
    ...files.filter((file) => !sameAsset(assets.get(file.name), file)).map((file) => file.name),
    ...extraAssets(release, files),
  ];
}

/** 로컬 릴리스 폴더에 없는 원격 자산 이름입니다. */
function extraAssets(release, files) {
  return release.assets
    .map((asset) => asset.name)
    .filter((name) => !files.some((file) => file.name === name));
}

/** 직전 릴리스 태그 이후의 커밋 제목 목록입니다. 직전 태그가 없으면 HEAD 커밋 제목만 씁니다. 게시 본문과 앱의 업데이트 안내가 같은 내용을 씁니다. */
function releaseNotes(ctx, info) {
  const git = (...args) => ctx.run('git', args, { cwd: ctx.root });
  const previous = git('tag', '--list', 'v*', '--merged', 'HEAD', '--sort=-v:refname')
    .split(/\r?\n/)
    .find((name) => /^v\d+\.\d+\.\d+$/.test(name) && name !== info.tag);
  return git('log', '--format=- %s', ...(previous ? [`${previous}..HEAD`] : ['-1', 'HEAD']));
}

/** HEAD 커밋 제목과 직전 릴리스 이후의 커밋 제목 목록으로 초안을 만듭니다. 본문 파일은 끝나면 지웁니다. */
function createDraft(ctx, info, repository) {
  const title = ctx.run('git', ['log', '-1', '--format=%s', 'HEAD'], { cwd: ctx.root });
  const notes = releaseNotes(ctx, info);
  const scratchRoot = path.join(ctx.root, 'target/tmp');
  fs.mkdirSync(scratchRoot, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(scratchRoot, 'release-notes-'));
  try {
    const file = path.join(scratch, 'notes.md');
    fs.writeFileSync(file, `${notes}\n`);
    ctx.run(
      'gh',
      [
        'release',
        'create',
        info.tag,
        '--repo',
        repository,
        '--draft',
        '--verify-tag',
        '--title',
        title,
        '--notes-file',
        file,
      ],
      { cwd: ctx.root },
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * 만들어 둔 로컬 릴리스를 GitHub 에 게시합니다. 확정 지점은 초안을 게시로 바꾸는 한 번뿐입니다.
 * 매번 원격 상태를 읽어 끝난 일은 건너뛰므로, 어디서 실패했든 같은 명령을 다시 실행하면 이어집니다.
 * 태그 이동·릴리스 삭제·강제 push 는 하지 않으며, 원격이 로컬과 어긋나면 고치지 않고 중단합니다.
 */
function publishRelease(ctx, info) {
  const { root, run } = ctx;
  if (run('git', ['rev-parse', MASTER], { cwd: root }) !== info.commit)
    throw new Error('HEAD must be the same commit as the local master branch.');
  const { relative, files } = checkReleaseFolder(root, info);
  run('gh', ['auth', 'status', '--active', '--hostname', 'github.com'], { cwd: root });

  const repository = githubRepository(run('git', ['remote', 'get-url', 'origin'], { cwd: root }));
  const remote = readRemoteRefs(ctx, info);
  let release = readRelease(ctx, repository, info.tag);
  const published = release?.isDraft === false;
  if (published) {
    const different = differingAssets(release, files);
    if (different.length)
      throw new Error(
        `${info.tag} is already published with different assets: ${different.join(', ')}`,
      );
    if (!remote.tag) throw new Error(`${info.tag} is published but its remote tag is missing.`);
  } else if (release) {
    const extra = extraAssets(release, files);
    if (extra.length)
      throw new Error(`Draft ${info.tag} has assets not in ${relative}: ${extra.join(', ')}`);
  }
  const uploaded = (file) =>
    sameAsset(
      release?.assets.find((asset) => asset.name === file.name),
      file,
    );
  const names = (list) => list.map((file) => file.name);
  // dry-run 이면 할 일, 아니면 이번 실행에서 한 일입니다
  const result = {
    ...info,
    repository,
    alreadyPublished: published,
    push: !published && (remote.master !== info.commit || !remote.tag),
    createDraft: !release,
    upload: names(files.filter((file) => !uploaded(file))),
    skip: names(files.filter(uploaded)),
    publish: !published,
  };
  if (info.dryRun) return result;

  if (!published) {
    if (result.push)
      run('git', ['push', '--atomic', 'origin', `${MASTER}:${MASTER}`, `refs/tags/${info.tag}`], {
        cwd: root,
      });
    if (result.createDraft) createDraft(ctx, info, repository);
    if (result.upload.length)
      run(
        'gh',
        [
          'release',
          'upload',
          info.tag,
          // gh 는 경로의 '#' 뒤를 표시 이름으로 읽으므로 저장소 기준 상대 경로를 넘깁니다
          ...result.upload.map((name) => `${relative}/${name}`),
          '--repo',
          repository,
          '--clobber',
        ],
        { cwd: root },
      );
    release = readRelease(ctx, repository, info.tag);
    if (!release) throw new Error(`Draft ${info.tag} was not found after uploading.`);
    const different = differingAssets(release, files);
    if (different.length)
      throw new Error(`Uploaded assets do not match ${relative}: ${different.join(', ')}`);
    run('gh', ['release', 'edit', info.tag, '--repo', repository, '--draft=false', '--latest'], {
      cwd: root,
    });
    // 초안의 주소는 임시 주소라서 게시한 뒤의 주소와 시각을 다시 읽습니다
    release = readRelease(ctx, repository, info.tag);
    if (release?.isDraft !== false) throw new Error(`${info.tag} is still not published.`);
  }

  // 업데이트 파일이 없던 때 만든 릴리스에는 latest.json 이 없습니다
  for (const name of ['SHA256SUMS', UPDATE_MANIFEST]) {
    if (!files.some((file) => file.name === name)) continue;
    const url = `https://github.com/${repository}/releases/latest/download/${name}`;
    const local = fs.readFileSync(path.join(root, relative, name), 'utf8');
    if (run('curl', ['-fsSL', url], { cwd: root }).trim() !== local.trim())
      throw new Error(`The latest release does not serve ${relative}/${name}.`);
  }
  const record = {
    schemaVersion: 1,
    tag: info.tag,
    commit: info.commit,
    url: release.url,
    publishedAt: release.publishedAt,
    assets: files.map((file) => ({ name: file.name, sha256: file.sha256 })),
  };
  fs.writeFileSync(
    path.join(root, relative, PUBLISH_RECORD),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return { ...result, url: release.url, record: `${relative}/${PUBLISH_RECORD}` };
}

/** 릴리스 준비·검사·로컬 태그·macOS 패키징·GitHub 게시의 공통 진입점입니다. */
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
    !['prepare', 'check', 'tag', 'macos', 'publish', 'all'].includes(action) ||
    rest.length ||
    (!['prepare', 'all'].includes(action) && versionArg !== undefined)
  )
    throw new Error(
      'Usage: release.mjs prepare X.Y.Z|check|tag|macos|publish|all [X.Y.Z] [--dry-run] [--keep-artifacts]',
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
  // 이미 만든 결과를 올리기만 하므로 서명 키와 Apple Silicon 이 필요 없습니다
  if (action === 'publish') return publishRelease(ctx, { action, version, tag, commit, dryRun });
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
