import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  buildEnvironment,
  checkIdentity,
  checkPdfium,
  checkTag,
  checkVersions,
  githubRepository,
  main,
  syncCargoLock,
  validateVersion,
  versionUpdates,
} from '../release.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureBase = path.join(ROOT, 'target/tmp/release-tests');
fs.mkdirSync(fixtureBase, { recursive: true });
const fixtures = [];
const CERTIFICATE = Buffer.from('public test signing certificate');
const PIN = {
  schemaVersion: 1,
  commonName: 'motolies',
  sha1: 'A'.repeat(40),
  sha256: createHash('sha256').update(CERTIFICATE).digest('hex').toUpperCase(),
  notAfter: '2035-01-01T00:00:00Z',
};
const APP = 'mPDF.app';
const ARCHIVE = 'mPDF.app.tar.gz';
const BINARY = 'mpdf';
const BUNDLE = 'target/aarch64-apple-darwin/release/bundle';
const PDFIUM = 'src-tauri/libs/mac-arm64';
/** 테스트에서 빌드한 사람의 홈으로 쓰는 가짜 경로 */
const TEST_HOME = '/Users/me';
/** 저장소의 fetch-pdfium.sh 가 고정한 PDFium 판 */
const PDFIUM_VERSION = /^PDFIUM_VERSION="([^"]+)"/m.exec(
  fs.readFileSync(path.join(ROOT, 'scripts/fetch-pdfium.sh'), 'utf8'),
)[1];
after(() => {
  for (const root of fixtures) fs.rmSync(root, { recursive: true, force: true });
});

/** 실제 저장소와 분리된 fixture 에서만 Git 이력을 만듭니다. */
function git(root, ...args) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=Release Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'tag.gpgSign=false',
      ...args,
    ],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** fixture 에 받아 둔 PDFium 처럼 판 표시와 라이브러리를 둡니다(Git 이 추적하지 않는 위치). */
function installPdfium(root, version = PDFIUM_VERSION) {
  fs.mkdirSync(path.join(root, PDFIUM, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, PDFIUM, '.pdfium-version'), `${version}\n`);
  fs.writeFileSync(path.join(root, PDFIUM, 'lib/libpdfium.dylib'), 'fixture pdfium');
}

/** 현재 매니페스트 구조를 복사해 외부 dependency 보존과 실제 Git 태그 검사를 함께 검증합니다. */
function fixture() {
  const root = fs.mkdtempSync(path.join(fixtureBase, 'case-'));
  fixtures.push(root);
  const files = [
    'package.json',
    'Cargo.toml',
    'Cargo.lock',
    'src-tauri/Cargo.toml',
    'src-tauri/tauri.conf.json',
    'LICENSE',
    'THIRD-PARTY-NOTICES.md',
    'scripts/fetch-pdfium.sh',
  ];
  for (const name of ['tauri.macos.conf.json', 'tauri.windows.conf.json'])
    if (fs.existsSync(path.join(ROOT, 'src-tauri', name))) files.push(`src-tauri/${name}`);
  // 설정이 연결한 서명 권한 파일(bundle.macOS.entitlements)도 실제 번들러처럼 읽을 수 있게 둡니다
  const { entitlements } = bundleConfig(ROOT);
  if (entitlements)
    files.push(path.relative(ROOT, path.resolve(ROOT, 'src-tauri', entitlements)));
  for (const name of fs.readdirSync(path.join(ROOT, 'crates')))
    files.push(`crates/${name}/Cargo.toml`);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  for (const [file, text] of versionUpdates(root, '1.2.3'))
    fs.writeFileSync(path.join(root, file), text);
  installPdfium(root);
  fs.mkdirSync(path.join(root, 'packaging'));
  fs.writeFileSync(path.join(root, 'packaging/signing-identity.json'), JSON.stringify(PIN));
  fs.writeFileSync(
    path.join(root, '.gitignore'),
    '/target/\n/release/\n/signing/\n/src-tauri/libs/\n',
  );
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'fixture');
  return root;
}

/** tauri.conf.json 과 macOS 설정을 합친 번들 설정에서 resources·frameworks·entitlements 를 읽습니다. */
function bundleConfig(root) {
  const merged = { resources: {}, frameworks: [], entitlements: undefined };
  for (const name of ['tauri.conf.json', 'tauri.macos.conf.json']) {
    const file = path.join(root, 'src-tauri', name);
    if (!fs.existsSync(file)) continue;
    const { bundle = {} } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const resources = bundle.resources ?? {};
    for (const [source, target] of Array.isArray(resources)
      ? resources.map((source) => [source, source.replaceAll('../', '_up_/')])
      : Object.entries(resources))
      merged.resources[source] = target;
    merged.frameworks.push(...(bundle.macOS?.frameworks ?? []));
    if (bundle.macOS && 'entitlements' in bundle.macOS)
      merged.entitlements = bundle.macOS.entitlements ?? undefined;
  }
  return merged;
}

/** 번들러가 앱 서명에 넣는 권한 목록입니다. 설정이 연결한 권한 파일이 없으면 빈 출력과 같습니다. */
function signedEntitlements(root) {
  const { entitlements } = bundleConfig(root);
  return entitlements ? fs.readFileSync(path.resolve(root, 'src-tauri', entitlements), 'utf8') : '';
}

/** hardened runtime 으로 서명한 앱의 `codesign --display --verbose=1` stderr 출력 */
const CODE_DIRECTORY = [
  'Executable=/fixture/mPDF.app/Contents/MacOS/mpdf',
  'Identifier=io.github.motolies.mpdf',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20500 size=52040 flags=0x10000(runtime) hashes=1623+7 location=embedded',
  'Signature size=1234',
].join('\n');

/** 가짜 GitHub 저장소의 상태입니다. fail 에 적은 단계는 원격에 반영된 뒤(upload 는 일부만) 한 번 실패합니다. */
function fakeRemote(master, state = {}) {
  return { url: 'git@github.com:owner/repo.git', master, fail: undefined, ...state };
}

/** 원격을 읽고 바꾸는 git·gh·curl 호출을 가짜 저장소 상태로 처리합니다. */
function remoteCommand(root, remote, program, args) {
  const tag = 'v1.2.3';
  const failAfter = (step) => {
    if (remote.fail !== step) return;
    remote.fail = undefined;
    throw new Error(`${step} failed`);
  };
  if (program === 'curl') {
    assert.equal(args[0], '-fsSL');
    const [, name] =
      /^https:\/\/github\.com\/owner\/repo\/releases\/latest\/download\/([\w.]+)$/.exec(args[1]);
    failAfter('curl');
    assert.equal(remote.release.isDraft, false);
    return remote.latest?.[name] ?? remote.release.bodies[name];
  }
  if (program === 'git') {
    if (args[0] === 'remote') return remote.url;
    if (args[0] === 'ls-remote') {
      assert.deepEqual(args, ['ls-remote', 'origin', 'refs/heads/master', `refs/tags/${tag}`]);
      return [
        remote.master && `${remote.master}\trefs/heads/master`,
        remote.tag && `${remote.tag}\trefs/tags/${tag}`,
      ]
        .filter(Boolean)
        .join('\n');
    }
    assert.deepEqual(args, [
      'push',
      '--atomic',
      'origin',
      'refs/heads/master:refs/heads/master',
      `refs/tags/${tag}`,
    ]);
    remote.master = git(root, 'rev-parse', 'refs/heads/master');
    remote.tag = git(root, 'rev-parse', `refs/tags/${tag}`);
    failAfter('push');
    return '';
  }
  if (args[0] === 'auth') {
    failAfter('auth');
    return '';
  }
  assert.equal(args[0], 'release');
  assert.equal(args[2], tag);
  assert.equal(args[args.indexOf('--repo') + 1], 'owner/repo');
  if (args[1] === 'view') {
    failAfter('view');
    if (!remote.release) throw new Error('gh failed (1): release not found');
    const { isDraft, assets } = remote.release;
    return JSON.stringify({
      isDraft,
      tagName: tag,
      assets,
      publishedAt: isDraft ? null : '2026-01-02T03:04:05Z',
      url: `https://github.com/owner/repo/releases/tag/${isDraft ? 'untagged-1' : tag}`,
    });
  }
  if (args[1] === 'create') {
    assert.equal(remote.release, undefined);
    assert.ok(remote.tag, '--verify-tag needs the remote tag');
    assert.ok(args.includes('--draft') && args.includes('--verify-tag'));
    remote.release = {
      isDraft: true,
      title: args[args.indexOf('--title') + 1],
      notes: fs.readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8'),
      assets: [],
      bodies: {},
    };
    failAfter('create');
    return '';
  }
  if (args[1] === 'upload') {
    assert.equal(remote.release.isDraft, true);
    assert.ok(args.includes('--clobber'));
    for (const file of args.slice(3, args.indexOf('--repo'))) {
      const body = fs.readFileSync(path.join(root, file));
      const name = path.basename(file);
      remote.release.bodies[name] = body.toString();
      remote.release.assets = remote.release.assets.filter((asset) => asset.name !== name);
      remote.release.assets.push({
        name,
        size: body.length,
        state: 'uploaded',
        digest: `sha256:${remote.corrupt === name ? '0'.repeat(64) : createHash('sha256').update(body).digest('hex')}`,
      });
      failAfter('upload');
    }
    return '';
  }
  assert.deepEqual(args.slice(1), [
    'edit',
    tag,
    '--repo',
    'owner/repo',
    '--draft=false',
    '--latest',
  ]);
  remote.release.isDraft = false;
  failAfter('edit');
  return '';
}

/** 실제 tar 를 돌립니다. 묶을 때 change 가 있으면 앱의 사본을 고쳐 어긋난 묶음을 만듭니다. */
function tar(root, args, change) {
  const run = (list) => {
    const result = spawnSync('/usr/bin/tar', list, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const from = args.indexOf('-C') + 1;
  if (!change || !args.includes('-czf')) return run(args);
  const source = fs.mkdtempSync(path.join(root, 'target/archive-'));
  const app = args[from + 1];
  fs.cpSync(path.join(args[from], app), path.join(source, app), {
    recursive: true,
    verbatimSymlinks: true,
  });
  change(source);
  run([...args.slice(0, from), source, ...fs.readdirSync(source)]);
}

/** OS 도구만 대체하고 Git·tar 는 fixture 에서 실제로 실행합니다. 원격을 쓰는 호출은 overrides.remote 가 있을 때만 받습니다. */
function runner(root, overrides = {}) {
  const calls = [];
  const run = (program, args, options = {}) => {
    calls.push({ program, args, options });
    if (
      overrides.remote &&
      (['gh', 'curl'].includes(program) ||
        (program === 'git' && ['ls-remote', 'push', 'remote'].includes(args[0])))
    )
      return remoteCommand(root, overrides.remote, program, args);
    if (program === 'git') return git(root, ...args);
    if (program === 'swift')
      return JSON.stringify({
        ...PIN,
        status: 'ready',
        keychain: '/test/login.keychain-db',
        ...overrides.identity,
      });
    if (program === '/usr/bin/tar') {
      tar(root, args, overrides.archive);
      return '';
    }
    if (program === 'pnpm') {
      assert.deepEqual(args.slice(0, 2), ['tauri', 'build']);
      assert.equal(options.cwd, root);
      assert.equal(options.env.APPLE_SIGNING_IDENTITY, PIN.sha1);
      assert.equal(options.env.CARGO_TARGET_DIR, path.join(root, 'target'));
      assert.equal(options.env.MPDF_BUILD_UPDATER, '1');
      assert.ok(
        options.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').includes(
          `--remap-path-prefix=${root}=/mpdf`,
        ),
      );
      assert.equal(options.env.CI, 'true');
      assert.equal(options.env.TAURI_BUNDLER_DMG_IGNORE_CI, 'false');
      assert.equal(options.env.APPLE_PASSWORD, undefined);
      assert.equal(options.env.APPLE_API_KEY_PATH, undefined);
      assert.deepEqual(args.slice(-2), ['--', '--locked']);
      // --config 는 RFC 7396 병합이라 서명 주체만 바꾸고 entitlements·frameworks 등 나머지 macOS 설정은 그대로 둡니다
      assert.deepEqual(JSON.parse(args[args.indexOf('--config') + 1]), {
        bundle: { macOS: { signingIdentity: PIN.sha1 } },
      });
      const bundle = path.join(root, BUNDLE);
      const app = path.join(bundle, 'macos', APP);
      fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
      fs.mkdirSync(path.join(app, 'Contents/Resources'));
      fs.writeFileSync(path.join(app, 'Contents/Info.plist'), 'fixture plist');
      fs.writeFileSync(path.join(app, 'Contents/MacOS', BINARY), 'fixture arm64 binary');
      fs.writeFileSync(path.join(app, 'Contents/Resources/data'), 'resource');
      // 실제 번들처럼 설정의 resources 와 macOS frameworks 를 따라 복사합니다
      const config = bundleConfig(root);
      const configDir = path.join(root, 'src-tauri');
      for (const [source, name] of Object.entries(config.resources)) {
        const dest = path.join(app, 'Contents/Resources', name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.resolve(configDir, source), dest);
      }
      for (const framework of config.frameworks) {
        const dest = path.join(app, 'Contents/Frameworks', path.basename(framework));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.resolve(configDir, framework), dest);
      }
      overrides.bundle?.(app, root);
      fs.symlinkSync('Resources/data', path.join(app, 'Contents/data'));
      fs.mkdirSync(path.join(bundle, 'dmg'));
      const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
      fs.writeFileSync(path.join(bundle, `dmg/mPDF_${version}_aarch64.dmg`), 'fixture dmg');
      return '';
    }
    if (program === '/usr/bin/plutil')
      return {
        CFBundleShortVersionString:
          overrides.version ??
          JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
        CFBundleVersion: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
          .version,
        CFBundleIdentifier: overrides.identifier ?? 'io.github.motolies.mpdf',
        LSMinimumSystemVersion: overrides.minimum ?? '15.0',
        CFBundleExecutable: overrides.executable ?? BINARY,
        'CFBundleDocumentTypes.0.LSItemContentTypes.0': overrides.documentType ?? 'com.adobe.pdf',
        'LSEnvironment.MallocSpaceEfficient': overrides.malloc ?? '1',
      }[args[1]];
    if (program === '/usr/bin/lipo') return overrides.arch ?? 'arm64';
    if (program === '/usr/bin/codesign') {
      if (overrides.signatureFailure && args[0] === '--verify')
        throw new Error('invalid signature');
      if (
        overrides.pdfiumSignatureFailure &&
        args[0] === '--verify' &&
        args.at(-1).endsWith('/Contents/Frameworks/libpdfium.dylib')
      )
        throw new Error('libpdfium.dylib: code object is not signed at all');
      if (args[0] === '--display' && args[1] === '--entitlements') {
        assert.deepEqual(args.slice(2, 4), ['-', '--xml']);
        return overrides.entitlements ?? signedEntitlements(root);
      }
      if (args[0] === '--display' && args[1] === '--verbose=1') {
        // 서명 정보는 stderr 로 나오므로 실행기에 stderr 를 달라고 해야 합니다
        assert.equal(options.output, 'stderr');
        return overrides.codeDirectory ?? CODE_DIRECTORY;
      }
      if (args[0] === '--display') {
        assert.match(args[1], /^--extract-certificates=/);
        fs.writeFileSync(
          `${args[1].slice('--extract-certificates='.length)}0`,
          overrides.certificate ?? CERTIFICATE,
        );
      }
      return '';
    }
    if (program.endsWith('/lsregister')) return '';
    if (program === '/usr/bin/hdiutil') {
      if (args[0] === 'attach') {
        const mount = args[args.indexOf('-mountpoint') + 1];
        fs.cpSync(path.join(root, BUNDLE, 'macos', APP), path.join(mount, APP), {
          recursive: true,
          verbatimSymlinks: true,
        });
        fs.symlinkSync(overrides.applications ?? '/Applications', path.join(mount, 'Applications'));
        if (overrides.dmgBinary)
          fs.writeFileSync(path.join(mount, APP, 'Contents/MacOS', BINARY), overrides.dmgBinary);
        overrides.dmg?.(path.join(mount, APP));
      }
      if (args[0] === 'detach') {
        fs.rmSync(path.join(args[1], APP), { recursive: true });
        fs.unlinkSync(path.join(args[1], 'Applications'));
      }
      return '';
    }
    throw new Error(`Unexpected command: ${program}`);
  };
  return { run, calls };
}

/** 릴리스 명령의 테스트 환경을 만듭니다. 산출물 정리는 실제로 돌리지 않고 부른 기록만 남깁니다. */
function context(root, overrides = {}) {
  const fake = runner(root, overrides);
  const cleans = [];
  return {
    ...fake,
    cleans,
    clean: (target) => {
      cleans.push(target);
      return { deleted: 0 };
    },
    root,
    platform: 'darwin',
    arch: 'arm64',
    env: {
      HOME: TEST_HOME,
      APPLE_PASSWORD: 'must-not-inherit',
      APPLE_API_KEY_PATH: '/private/key',
      CI: 'false',
      TAURI_BUNDLER_DMG_IGNORE_CI: 'true',
    },
    now: new Date('2026-01-01'),
  };
}

test('strict stable versions reject suffixes and leading zeroes', () => {
  assert.equal(validateVersion('0.1.0'), '0.1.0');
  for (const version of [
    'v1.0.0',
    '01.0.0',
    '1.2',
    '1.2.3-rc.1',
    '1.2.3+build',
    '../1.2.3',
    undefined,
  ])
    assert.throws(() => validateVersion(version));
});

test('prepare changes all app versions and only local Cargo.lock packages', () => {
  const root = fixture();
  const before = fs.readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
  const ctx = context(root);
  const result = main(['prepare', '2.3.4'], ctx);
  assert.deepEqual(result.files.sort(), [
    'Cargo.lock',
    'Cargo.toml',
    'package.json',
    'src-tauri/tauri.conf.json',
  ]);
  assert.equal(checkVersions(root), '2.3.4');
  const afterText = fs.readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
  const external = (text) =>
    text
      .split('[[package]]')
      .filter((block) => /^source\s*=/m.test(block))
      .join('[[package]]');
  assert.equal(external(afterText), external(before));
  const scanVersion = /name = "mpdf-scan"\nversion = "[^"]+"/;
  assert.equal(afterText.match(scanVersion)?.[0], before.match(scanVersion)[0]);
  for (const name of ['mpdf', 'mpdf-core', 'mpdf-update'])
    assert.match(afterText, new RegExp(`name = "${name}"\\nversion = "2\\.3\\.4"`));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'))).version,
    '2.3.4',
  );
  assert.match(fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8'), /version = "2.3.4"/);
});

test('prepare dry-run never writes and actual prepare rejects dirty workspaces', () => {
  const root = fixture();
  const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  fs.writeFileSync(path.join(root, 'untracked'), 'keep');
  assert.equal(main(['prepare', '2.0.0', '--dry-run'], context(root)).dryRun, true);
  assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), before);
  assert.throws(() => main(['prepare', '2.0.0'], context(root)), /clean working tree/);
});

test('lock sync refuses missing or duplicate local crate records', () => {
  assert.throws(() => syncCargoLock('version = 4\n', ['mpdf-core'], '1.0.0'), /Missing/);
  assert.throws(
    () => syncCargoLock('[[package]]\nname = "mpdf-core"\n', ['mpdf-core'], '1.0.0'),
    /Missing/,
  );
  const block = '[[package]]\nname = "mpdf-core"\nversion = "0.1.0"\n';
  assert.throws(() => syncCargoLock(block + block, ['mpdf-core'], '1.0.0'), /Duplicate/);
});

test('check rejects manifest mismatch', () => {
  const root = fixture();
  const file = path.join(root, 'src-tauri/tauri.conf.json');
  const doc = JSON.parse(fs.readFileSync(file));
  doc.version = '9.0.0';
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.throws(() => checkVersions(root), /mismatch/);
});

test('tag creates one annotated local tag and never pushes', () => {
  const root = fixture();
  const ctx = context(root);
  assert.equal(main(['tag', '--dry-run'], ctx).tag, 'v1.2.3');
  assert.equal(git(root, 'tag'), '');
  main(['tag'], ctx);
  assert.equal(checkTag(ctx.run, root, '1.2.3'), 'v1.2.3');
  assert.equal(git(root, 'cat-file', '-t', 'v1.2.3'), 'tag');
  assert.equal(git(root, 'tag', '-l', '--format=%(contents:subject)', 'v1.2.3'), 'mPDF v1.2.3');
  assert.equal(
    ctx.calls.some((call) => call.args.includes('push')),
    false,
  );
  assert.throws(() => main(['tag'], ctx), /already exists/);
});

test('check rejects missing, lightweight, multiple, and ancestor-only release tags', () => {
  const root = fixture();
  const { run } = runner(root);
  assert.throws(() => checkTag(run, root, '1.2.3'), /exactly one/);
  git(root, 'tag', 'v1.2.3');
  assert.throws(() => checkTag(run, root, '1.2.3'), /annotated/);
  git(root, 'tag', '-d', 'v1.2.3');
  git(root, 'tag', '-a', 'v1.2.3', '-m', 'release');
  git(root, 'tag', '-a', 'v1.2.4', '-m', 'other');
  assert.throws(() => checkTag(run, root, '1.2.3'), /exactly one/);
  git(root, 'tag', '-d', 'v1.2.4');
  git(root, 'commit', '--allow-empty', '-qm', 'after tag');
  assert.throws(() => checkTag(run, root, '1.2.3'), /exactly one/);
});

test('identity pin requires matching ready identity and valid expiration', () => {
  const root = fixture();
  assert.equal(checkIdentity(runner(root).run, root).sha256, PIN.sha256);
  assert.throws(
    () => checkIdentity(runner(root, { identity: { status: 'missing' } }).run, root),
    /identity/,
  );
  assert.throws(
    () => checkIdentity(runner(root, { identity: { sha1: 'B'.repeat(40) } }).run, root),
    /identity/,
  );
  assert.throws(() => checkIdentity(runner(root).run, root, new Date('2040-01-01')), /expired/);
});

// 앱 이름으로 만든 옛 인증서는 키체인과 고정 정보가 서로 맞아도 받지 않습니다.
test('identity pin with a name other than the shared certificate is rejected', () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, 'packaging/signing-identity.json'),
    JSON.stringify({ ...PIN, commonName: 'mPDF' }),
  );
  assert.throws(
    () => checkIdentity(runner(root, { identity: { commonName: 'mPDF' } }).run, root),
    /Invalid signing identity pin/,
  );
});

test('macos dry-run validates without building, tagging, or publishing', () => {
  const root = fixture();
  const ctx = context(root);
  main(['tag'], ctx);
  assert.equal(main(['macos', '--dry-run'], ctx).output, 'release/v1.2.3');
  assert.equal(
    ctx.calls.some((call) => call.program === 'pnpm'),
    false,
  );
  assert.equal(fs.existsSync(path.join(root, 'release')), false);
});

test('successful packaging keeps only distribution files, and refuses overwrite', () => {
  const root = fixture();
  const ctx = context(root);
  main(['tag'], ctx);
  assert.equal(main(['macos'], ctx).output, 'release/v1.2.3');
  const output = path.join(root, 'release/v1.2.3');
  assert.deepEqual(fs.readdirSync(output).sort(), ASSETS);
  const manifest = JSON.parse(fs.readFileSync(path.join(output, 'manifest.json')));
  assert.equal(manifest.notarized, false);
  assert.equal(manifest.product, 'mPDF');
  assert.equal(manifest.bundleIdentifier, 'io.github.motolies.mpdf');
  assert.equal(manifest.minimumSystemVersion, '15.0');
  const sums = fs.readFileSync(path.join(output, 'SHA256SUMS'), 'utf8');
  assert.match(sums, /mPDF_1\.2\.3_aarch64\.dmg/);
  assert.doesNotMatch(sums, /mPDF\.app\//);
  assert.equal(
    manifest.executableSha256,
    createHash('sha256').update('fixture arm64 binary').digest('hex'),
  );
  const verifies = ctx.calls.filter(
    (call) => call.program === '/usr/bin/codesign' && call.args[0] === '--verify',
  );
  // 배포 앱, DMG 안의 앱, 업데이트 묶음 안의 앱마다 PDFium 하나, 앱 전체 하나
  assert.equal(verifies.length, 6);
  const pdfium = verifies.filter((call) => call.args.at(-1).endsWith('libpdfium.dylib'));
  assert.equal(pdfium.length, 3);
  for (const call of pdfium) {
    assert.deepEqual(call.args.slice(0, 2), ['--verify', '--strict']);
    assert.match(call.args.at(-1), /mPDF\.app\/Contents\/Frameworks\/libpdfium\.dylib$/);
  }
  // 같은 세 앱마다 권한 목록과 hardened runtime 을 봅니다
  const displays = ctx.calls.filter(
    (call) => call.program === '/usr/bin/codesign' && call.args[0] === '--display',
  );
  assert.equal(displays.filter((call) => call.args[1] === '--entitlements').length, 3);
  assert.equal(displays.filter((call) => call.args[1] === '--verbose=1').length, 3);
  assert.throws(() => main(['macos'], ctx), /already exists/);
  assert.equal(fs.existsSync(path.join(root, 'release/.release.lock')), false);
});

test('packaging archives the verified app and describes it for the updater', () => {
  const root = fixture();
  git(root, 'tag', '-a', 'v1.2.2', '-m', 'previous');
  git(root, 'commit', '--allow-empty', '-qm', '첫 기능');
  git(root, 'commit', '--allow-empty', '-qm', '둘째 기능');
  const ctx = context(root);
  main(['tag'], ctx);
  main(['macos'], ctx);
  const output = path.join(root, 'release/v1.2.3');
  const read = (name) => fs.readFileSync(path.join(output, name), 'utf8');
  const hash = (name) =>
    createHash('sha256')
      .update(fs.readFileSync(path.join(output, name)))
      .digest('hex');
  assert.deepEqual(fs.readdirSync(output).sort(), ASSETS);
  assert.deepEqual(JSON.parse(read('latest.json')), {
    schemaVersion: 1,
    version: '1.2.3',
    notes: '- 둘째 기능\n- 첫 기능',
    pub_date: '2026-01-01T00:00:00.000Z',
    platforms: {
      'darwin-aarch64': {
        url: `https://github.com/motolies/mPDF/releases/download/v1.2.3/${ARCHIVE}`,
        sha256: hash(ARCHIVE),
        size: fs.statSync(path.join(output, ARCHIVE)).size,
      },
    },
  });
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.schemaVersion, 2);
  assert.deepEqual(manifest.updater, { archive: ARCHIVE, archiveSha256: hash(ARCHIVE) });
  assert.equal(
    read('SHA256SUMS'),
    [DMG, ARCHIVE, 'latest.json', 'manifest.json']
      .map((name) => `${hash(name)}  ${name}\n`)
      .join(''),
  );
  // 묶음은 DMG 검증이 끝난 뒤에 만들고, 만든 다음 다시 풀어 봅니다
  const tars = ctx.calls.filter((call) => call.program === '/usr/bin/tar');
  assert.equal(tars.length, 2);
  const { args } = tars[0];
  assert.deepEqual(args.slice(0, 5), [
    '--no-mac-metadata',
    '--no-xattrs',
    '--no-acls',
    '--numeric-owner',
    '-czf',
  ]);
  assert.equal(path.basename(args[5]), ARCHIVE);
  assert.deepEqual(args.slice(6), ['-C', path.join(root, BUNDLE, 'macos'), APP]);
  assert.deepEqual(tars[1].args.slice(0, 3), ['-xzf', args[5], '-C']);
  const detach = ctx.calls.findIndex(
    (call) => call.program === '/usr/bin/hdiutil' && call.args[0] === 'detach',
  );
  assert.ok(detach >= 0 && detach < ctx.calls.indexOf(tars[0]));
});

test('the update archive keeps links and modes and leaves out macOS side files', () => {
  const root = fixture();
  const ctx = context(root, {
    bundle: (app) => {
      fs.chmodSync(path.join(app, 'Contents/MacOS', BINARY), 0o755);
      const args = ['-w', 'com.example.note', 'x', path.join(app, 'Contents/Resources/data')];
      assert.equal(spawnSync('/usr/bin/xattr', args).status, 0);
    },
  });
  main(['tag'], ctx);
  main(['macos'], ctx);
  const archive = path.join(root, 'release/v1.2.3', ARCHIVE);
  // tar 는 `._` 항목을 풀면서 합쳐 버리므로 압축을 푼 바이트에서 찾습니다
  const bytes = gunzipSync(fs.readFileSync(archive));
  assert.equal(bytes.includes('._'), false);
  assert.equal(bytes.includes('com.example.note'), false);
  const directory = path.join(root, 'target/unpacked');
  fs.mkdirSync(directory);
  tar(root, ['-xzf', archive, '-C', directory]);
  assert.deepEqual(fs.readdirSync(directory), [APP]);
  const contents = path.join(directory, APP, 'Contents');
  assert.equal(fs.readlinkSync(path.join(contents, 'data')), 'Resources/data');
  assert.equal(fs.statSync(path.join(contents, 'MacOS', BINARY)).mode & 0o111, 0o111);
});

/** 이미 끝난 프로세스의 PID (자식 프로세스를 돌려 끝낸 뒤의 번호) */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  return child.pid;
}

/** release 폴더에 잠금 파일과 남은 staging 폴더를 만듭니다 */
function leftover(root, lockText, stagings) {
  const releases = path.join(root, 'release');
  fs.mkdirSync(releases, { recursive: true });
  for (const name of stagings) {
    fs.mkdirSync(path.join(releases, name), { recursive: true });
    fs.writeFileSync(path.join(releases, name, 'partial'), 'partial');
  }
  fs.writeFileSync(path.join(releases, '.release.lock'), lockText);
  return path.join(releases, '.release.lock');
}

test('packaging takes over a lock left by a dead process and removes its staging folders', () => {
  const root = fixture();
  const lock = leftover(root, `${deadPid()}\n`, ['.staging-v1.2.3-old', '.staging-v1.2.0-old']);
  // 빌드하는 동안 잠금에는 이 프로세스의 PID 가 적혀 있습니다
  let held;
  const ctx = context(root, { bundle: () => (held = fs.readFileSync(lock, 'utf8')) });
  main(['tag'], ctx);
  assert.equal(main(['macos'], ctx).output, 'release/v1.2.3');
  assert.equal(held, `${process.pid}\n`);
  assert.deepEqual(fs.readdirSync(path.join(root, 'release')), ['v1.2.3']);
});

test('packaging refuses a lock held by a live process and names its PID and path', () => {
  const root = fixture();
  const lock = leftover(root, `${process.pid}\n`, ['.staging-v1.2.3-live']);
  const ctx = context(root);
  main(['tag'], ctx);
  assert.throws(
    () => main(['macos'], ctx),
    (error) => error.message.includes(`PID ${process.pid}`) && error.message.includes(lock),
  );
  assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\n`);
  assert.equal(fs.existsSync(path.join(root, 'release/.staging-v1.2.3-live/partial')), true);
  assert.equal(
    ctx.calls.some((call) => call.program === 'pnpm'),
    false,
  );
});

test('packaging refuses a lock without an owner PID instead of guessing', () => {
  const root = fixture();
  const lock = leftover(root, '', []);
  const ctx = context(root);
  main(['tag'], ctx);
  assert.throws(
    () => main(['macos'], ctx),
    (error) => /no owner PID/.test(error.message) && error.message.includes(lock),
  );
  assert.equal(fs.existsSync(lock), true);
});

for (const [name, overrides, expected] of [
  ['bad signature', { signatureFailure: true }, /invalid signature/],
  ['unsigned PDFium', { pdfiumSignatureFailure: true }, /libpdfium\.dylib: code object/],
  ['wrong certificate', { certificate: Buffer.from('other cert') }, /certificate/],
  ['wrong app version', { version: '9.9.9' }, /CFBundleShortVersionString/],
  ['wrong bundle identifier', { identifier: 'dev.mpdf.desktop' }, /bundle identifier/],
  ['wrong minimum macOS', { minimum: '10.13' }, /minimum macOS/],
  ['wrong executable', { executable: 'mpdf-desktop' }, /bundle executable/],
  ['wrong architecture', { arch: 'x86_64' }, /arm64/],
  ['missing PDF document type', { documentType: 'public.folder' }, /PDF documents/],
  ['missing allocator setting', { malloc: '0' }, /MallocSpaceEfficient/],
  ['missing library-validation entitlement', { entitlements: '' }, /cannot load libpdfium\.dylib/],
  [
    'library validation left on',
    {
      entitlements:
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.disable-library-validation</key><false/></dict></plist>',
    },
    /cannot load libpdfium\.dylib/,
  ],
  [
    'no hardened runtime',
    {
      codeDirectory:
        'CodeDirectory v=20500 size=431 flags=0x2(adhoc) hashes=2+7 location=embedded',
    },
    /hardened runtime/,
  ],
  ['unreadable signature details', { codeDirectory: 'Signature=adhoc' }, /hardened runtime/],
  [
    'a home path in the executable',
    {
      bundle: (app) =>
        fs.writeFileSync(
          path.join(app, 'Contents/MacOS', BINARY),
          `binary\0${TEST_HOME}/.cargo/registry/src/x.rs\0`,
        ),
    },
    /local home directory path/,
  ],
  [
    'a repository path in the executable',
    {
      bundle: (app, root) =>
        fs.writeFileSync(path.join(app, 'Contents/MacOS', BINARY), `binary\0${root}/src-tauri\0`),
    },
    /local repository path/,
  ],
  [
    'a home path in the update archive executable',
    {
      archive: (directory) =>
        fs.writeFileSync(path.join(directory, APP, 'Contents/MacOS', BINARY), `${TEST_HOME}/x`),
    },
    /local home directory path/,
  ],
  ['wrong DMG app', { dmgBinary: 'wrong binary' }, /different application/],
  ['wrong Applications link', { applications: '/Other' }, /Applications link/],
  [
    'wrong app in the update archive',
    {
      archive: (directory) =>
        fs.writeFileSync(path.join(directory, APP, 'Contents/MacOS', BINARY), 'wrong binary'),
    },
    /archive contains a different application/,
  ],
  [
    'missing notice in the update archive',
    {
      archive: (directory) =>
        fs.unlinkSync(path.join(directory, APP, 'Contents/Resources/LICENSE')),
    },
    /Bundled LICENSE/,
  ],
  [
    'missing PDFium in the update archive',
    {
      archive: (directory) =>
        fs.unlinkSync(path.join(directory, APP, 'Contents/Frameworks/libpdfium.dylib')),
    },
    /Bundled libpdfium\.dylib is missing/,
  ],
  [
    'extra file in the update archive',
    { archive: (directory) => fs.writeFileSync(path.join(directory, 'extra'), 'x') },
    /contain only mPDF\.app/,
  ],
])
  test(`packaging does not publish after ${name}`, () => {
    const root = fixture();
    const ctx = context(root, overrides);
    main(['tag'], ctx);
    assert.throws(() => main(['macos'], ctx), expected);
    assert.equal(fs.existsSync(path.join(root, 'release/v1.2.3')), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'release')), []);
    if (overrides.dmgBinary || overrides.applications)
      assert.equal(
        ctx.calls.some((call) => call.program === '/usr/bin/hdiutil' && call.args[0] === 'detach'),
        true,
      );
  });

// 배포하는 앱과 DMG 안의 앱 모두 저장소와 같은 라이선스·고지를 담아야 합니다.
test('packaging requires the license and third-party notices inside both the app and the DMG', () => {
  for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) {
    const resource = (app) => path.join(app, 'Contents/Resources', name);
    for (const overrides of [
      { bundle: (app) => fs.unlinkSync(resource(app)) },
      { bundle: (app) => fs.writeFileSync(resource(app), 'old') },
      { dmg: (app) => fs.unlinkSync(resource(app)) },
    ]) {
      const root = fixture();
      main(['tag'], context(root));
      assert.throws(
        () => main(['macos'], context(root, overrides)),
        (error) => error.message.startsWith(`Bundled ${name} is missing or differs`),
      );
      assert.equal(fs.existsSync(path.join(root, 'release/v1.2.3')), false);
    }
  }
});

// PDFium 이 빠진 앱은 문서를 열지 못합니다. 서명으로 내용이 바뀌므로 원본과 해시는 비교하지 않습니다.
test('packaging requires PDFium in Contents/Frameworks of both the app and the DMG', () => {
  const library = (app) => path.join(app, 'Contents/Frameworks/libpdfium.dylib');
  for (const overrides of [
    { bundle: (app) => fs.unlinkSync(library(app)) },
    { dmg: (app) => fs.unlinkSync(library(app)) },
  ]) {
    const root = fixture();
    main(['tag'], context(root));
    assert.throws(
      () => main(['macos'], context(root, overrides)),
      /Bundled libpdfium\.dylib is missing from Contents\/Frameworks/,
    );
    assert.equal(fs.existsSync(path.join(root, 'release/v1.2.3')), false);
  }
  // 서명이 바꾼 라이브러리 내용은 그대로 받아들입니다
  const root = fixture();
  main(['tag'], context(root));
  const resigned = context(root, {
    bundle: (app) => fs.writeFileSync(library(app), 'signed pdfium'),
  });
  assert.equal(main(['macos'], resigned).output, 'release/v1.2.3');
});

// 설정에서 권한 파일 연결(bundle.macOS.entitlements)이 빠지면 자체 서명 앱이 PDFium 을 불러오지 못하므로 게시하지 않습니다.
test('packaging refuses an app built without the entitlements link', () => {
  const root = fixture();
  assert.match(signedEntitlements(root), /disable-library-validation/);
  const file = path.join(root, 'src-tauri/tauri.conf.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete config.bundle.macOS.entitlements;
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(root, 'commit', '-qam', 'drop entitlements');
  const ctx = context(root);
  main(['tag'], ctx);
  assert.throws(
    () => main(['macos'], ctx),
    /cannot load libpdfium\.dylib: its signature lacks the com\.apple\.security\.cs\.disable-library-validation entitlement/,
  );
  assert.deepEqual(fs.readdirSync(path.join(root, 'release')), []);
});

// 받아 둔 PDFium 이 고정한 판이 아니거나 라이브러리가 없으면 쓰기·빌드 전에 멈춥니다.
test('check, macos and all require the pinned PDFium before writes; prepare and tag do not', () => {
  const root = fixture();
  assert.equal(checkPdfium(root), PDFIUM_VERSION);
  main(['tag'], context(root));
  const stamp = path.join(root, PDFIUM, '.pdfium-version');
  const library = path.join(root, PDFIUM, 'lib/libpdfium.dylib');
  for (const [breakIt, expected] of [
    [() => fs.unlinkSync(stamp), /not installed .*missing.*fetch-pdfium\.sh mac-arm64/],
    [() => fs.writeFileSync(stamp, '1234\n'), /not installed .*1234.*fetch-pdfium\.sh mac-arm64/],
    [() => fs.unlinkSync(library), /Missing .*libpdfium\.dylib.*fetch-pdfium\.sh mac-arm64/],
  ]) {
    installPdfium(root);
    breakIt();
    const head = git(root, 'rev-parse', 'HEAD');
    for (const args of [['check'], ['macos'], ['macos', '--dry-run'], ['all'], ['all', '2.0.0']]) {
      const ctx = context(root);
      assert.throws(() => main(args, ctx), expected);
      assert.equal(
        ctx.calls.some((call) => call.program === 'pnpm'),
        false,
      );
    }
    assert.equal(checkVersions(root), '1.2.3');
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(fs.existsSync(path.join(root, 'release')), false);
    assert.equal(main(['prepare', '2.0.0', '--dry-run'], context(root)).dryRun, true);
  }
  const fresh = fixture();
  fs.unlinkSync(path.join(fresh, PDFIUM, '.pdfium-version'));
  assert.equal(main(['tag'], context(fresh)).tag, 'v1.2.3');
});

// 같은 버전 준비는 버전과 무관한 JSON 배치를 바꾸지 않습니다.
test('same version preserves all manifest formatting', () => {
  for (const [file, content] of versionUpdates(
    ROOT,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
  )) {
    assert.equal(content, fs.readFileSync(path.join(ROOT, file), 'utf8'));
  }
});

// 자동 흐름은 fixture 에서만 실제 버전 커밋과 태그를 만듭니다.
test('all prepares, commits only versions, tags and packages in order', () => {
  const root = fixture();
  const before = git(root, 'rev-parse', 'HEAD');
  const ctx = context(root);
  assert.equal(main(['all', '2.3.4'], ctx).output, 'release/v2.3.4');
  assert.notEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(root, 'log', '-1', '--format=%s'), '릴리스 버전 v2.3.4 준비');
  assert.equal(checkVersions(root), '2.3.4');
  assert.equal(checkTag(ctx.run, root, '2.3.4'), 'v2.3.4');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(
    ctx.calls.some((call) => call.program === 'git' && call.args[0] === 'push'),
    false,
  );
});

test('all dry-run describes steps without changing versions or Git', () => {
  const root = fixture();
  const before = git(root, 'rev-parse', 'HEAD');
  const result = main(['all', '2.3.4', '--dry-run'], context(root));
  assert.deepEqual(result.steps, ['prepare', 'commit', 'tag', 'check', 'macos']);
  assert.equal(checkVersions(root), '1.2.3');
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(root, 'tag', '--list'), '');
  assert.equal(fs.existsSync(path.join(root, 'release')), false);
});

test('all rejects dirty workspaces, unavailable signing and tag collisions before writes', () => {
  const root = fixture();
  const before = git(root, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'unfinished'), 'keep');
  assert.throws(() => main(['all', '2.3.4'], context(root)), /clean working tree/);
  fs.unlinkSync(path.join(root, 'unfinished'));
  assert.throws(
    () => main(['all', '2.3.4'], context(root, { identity: { status: 'missing' } })),
    /identity/,
  );
  git(root, 'tag', '-a', 'v2.3.4', '-m', 'existing');
  assert.throws(() => main(['all', '2.3.4'], context(root)), /Tag already exists/);
  assert.equal(checkVersions(root), '1.2.3');
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('all resumes a failed build without changing its existing commit or tag', () => {
  const root = fixture();
  assert.throws(
    () => main(['all'], context(root, { signatureFailure: true })),
    /invalid signature/,
  );
  const before = git(root, 'rev-parse', 'HEAD');
  const tag = git(root, 'rev-parse', 'v1.2.3');
  assert.equal(main(['all'], context(root)).output, 'release/v1.2.3');
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(root, 'rev-parse', 'v1.2.3'), tag);
  assert.throws(() => main(['all'], context(root)), /Release already exists/);
});

// 정리는 결과 게시와 릴리스 잠금 해제가 끝난 뒤 한 번만 돕니다. all 도 같은 지점을 지납니다.
test('successful packaging cleans build artifacts once after publishing and unlocking', () => {
  const root = fixture();
  const ctx = context(root);
  const seen = [];
  ctx.clean = (target) => {
    seen.push({
      target,
      published: fs.existsSync(path.join(root, 'release/v1.2.3/manifest.json')),
      locked: fs.existsSync(path.join(root, 'release/.release.lock')),
    });
    return { deleted: 3 };
  };
  main(['tag'], ctx);
  const result = main(['macos'], ctx);
  assert.deepEqual(seen, [{ target: root, published: true, locked: false }]);
  assert.deepEqual(result.artifacts, { deleted: 3 });
  assertUnregistered(ctx, root);
  const other = fixture();
  const all = context(other);
  assert.equal(main(['all', '2.3.4'], all).output, 'release/v2.3.4');
  assert.deepEqual(all.cleans, [other]);
});

// 이미 게시한 릴리스는 정리 실패로 실패하지 않습니다.
test('a failing cleanup only warns and keeps the release successful', (t) => {
  const warn = t.mock.method(console, 'error', () => {});
  const root = fixture();
  const ctx = context(root);
  ctx.clean = () => {
    throw new Error('disk busy');
  };
  main(['tag'], ctx);
  const result = main(['macos'], ctx);
  assert.equal(result.output, 'release/v1.2.3');
  assert.deepEqual(result.artifacts, { error: 'disk busy' });
  assert.equal(fs.existsSync(path.join(root, 'release/v1.2.3/manifest.json')), true);
  assert.match(String(warn.mock.calls.at(-1).arguments[0]), /Warning: .*disk busy/);
});

// 미리 보기·검사·태그와 실패한 패키징은 산출물을 지우지 않습니다.
test('dry-run, check, tag and failed packaging never clean', () => {
  const root = fixture();
  const ctx = context(root);
  main(['tag', '--dry-run'], ctx);
  main(['tag'], ctx);
  main(['check'], ctx);
  main(['macos', '--dry-run'], ctx);
  main(['all', '--dry-run'], ctx);
  assert.deepEqual(ctx.cleans, []);
  const failed = context(root, { signatureFailure: true });
  assert.throws(() => main(['macos'], failed), /invalid signature/);
  assert.throws(() => main(['all'], failed), /invalid signature/);
  assert.deepEqual(failed.cleans, []);
  assert.deepEqual(unregistrations(ctx), []);
  assert.deepEqual(unregistrations(failed), Array(2).fill(['-u', path.join(root, BUNDLE, 'macos', APP)]));
});

/** 패키징에서 만든 세 사본의 등록 해제 경로와 순서를 확인합니다. */
function assertUnregistered(ctx, root) {
  const apps = unregistrations(ctx);
  assert.deepEqual(apps.map(([flag]) => flag), ['-u', '-u', '-u']);
  assert.match(apps[0][1], /\/mount\/mPDF\.app$/);
  assert.match(apps[1][1], /\/updater\/mPDF\.app$/);
  assert.deepEqual(apps[2], ['-u', path.join(root, BUNDLE, 'macos', APP)]);
}

/** 테스트 실행기가 받은 LaunchServices 명령의 인자를 모읍니다. */
function unregistrations(ctx) {
  return ctx.calls.filter(({ program }) => program.endsWith('/lsregister')).map(({ args }) => args);
}

// --keep-artifacts 는 macos 와 all 모두에서 정리를 건너뜁니다.
test('--keep-artifacts skips the cleanup for macos and all', () => {
  const root = fixture();
  const ctx = context(root);
  main(['tag'], ctx);
  const result = main(['macos', '--keep-artifacts'], ctx);
  assert.equal(result.output, 'release/v1.2.3');
  assert.equal(result.artifacts, undefined);
  assert.deepEqual(ctx.cleans, []);
  assertUnregistered(ctx, root);
  const other = fixture();
  const all = context(other);
  assert.equal(main(['all', '2.3.4', '--keep-artifacts'], all).output, 'release/v2.3.4');
  assert.deepEqual(all.cleans, []);
});

// 겹치는 접두는 rustc 가 마지막 것을 쓰므로 홈보다 그 아래의 Cargo 홈·저장소가 뒤에 와야 합니다.
test('release builds remap local paths, most specific last', () => {
  const flags = (env, root) =>
    buildEnvironment(env, PIN, '/target', root).CARGO_ENCODED_RUSTFLAGS.split('\x1f');
  assert.deepEqual(flags({ HOME: '/Users/me' }, '/Users/me/my work/mPDF'), [
    '--remap-path-prefix=/Users/me=/home',
    '--remap-path-prefix=/Users/me/.cargo=/cargo',
    '--remap-path-prefix=/Users/me/my work/mPDF=/mpdf',
  ]);
  const nested = { HOME: '/Users/me', CARGO_HOME: '/Users/me/src/mPDF/.cargo' };
  assert.deepEqual(flags(nested, '/Users/me/src/mPDF'), [
    '--remap-path-prefix=/Users/me=/home',
    '--remap-path-prefix=/Users/me/src/mPDF=/mpdf',
    '--remap-path-prefix=/Users/me/src/mPDF/.cargo=/cargo',
  ]);
});

// 환경 오염을 발견하면 버전 파일·커밋·태그 생성 전에 실패해야 합니다.
test('all release entrypoints reject development environment before writes', () => {
  const root = fixture();
  const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  const commit = git(root, 'rev-parse', 'HEAD');
  for (const key of [
    'MPDF_RUNTIME_MODE',
    'MPDF_CHECKOUT_ROOT',
    'MPDF_WORKTREE_ID',
    'MPDF_RUNTIME_ROOT',
    'VITE_MPDF_RUNTIME_MODE',
    'VITE_MPDF_RUNTIME_TITLE',
    'MPDF_BUILD_UPDATER',
    'MPDF_UPDATER_ENDPOINT',
    'TAURI_CONFIG',
    'TAURI_ENV_DEBUG',
    'RUSTFLAGS',
    'CARGO_ENCODED_RUSTFLAGS',
  ]) {
    for (const args of [
      ['prepare', '3.0.0'],
      ['tag'],
      ['all', '3.0.0'],
      ['check'],
      ['macos'],
      ['publish'],
    ]) {
      const ctx = context(root);
      ctx.env[key] = 'private-value';
      assert.throws(
        () => main(args, ctx),
        (error) => error.message.includes(key) && !error.message.includes('private-value'),
      );
    }
  }
  // 빈 값은 설정하지 않은 것과 같으므로 막지 않습니다
  const empty = context(root);
  empty.env.MPDF_RUNTIME_MODE = '  ';
  assert.equal(main(['prepare', '3.0.0', '--dry-run'], empty).dryRun, true);
  assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), before);
  assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(root, 'tag', '--list'), '');
});

test('release rejects persisted development config and runtime env files', () => {
  const root = fixture();
  const configFile = path.join(root, 'src-tauri/tauri.conf.json');
  const base = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  for (const override of [
    { identifier: 'io.github.motolies.mpdf.dev.a' },
    { productName: 'mPDF Dev' },
    { app: { ...base.app, windows: [{ dataStoreIdentifier: Array(16).fill(1) }] } },
    { app: { ...base.app, windows: [{ profileIdentifier: Array(16).fill(1) }] } },
    { app: { ...base.app, windows: [{ dataDirectory: 'target/runtime/x' }] } },
    { app: { ...base.app, windows: [{ title: 'mPDF Dev · checkout' }] } },
    { app: { ...base.app, appDirectoriesOverride: { data: 'target/runtime/x' } } },
  ]) {
    fs.writeFileSync(configFile, JSON.stringify({ ...base, ...override }));
    assert.throws(() => main(['prepare', '3.0.0', '--dry-run'], context(root)), /Non-production/);
  }
  fs.writeFileSync(configFile, JSON.stringify(base));
  // macOS 설정 파일은 tauri.conf.json 위에 합쳐지므로 같은 기준으로 봅니다
  const macos = path.join(root, 'src-tauri/tauri.macos.conf.json');
  const macosBefore = fs.existsSync(macos) ? fs.readFileSync(macos, 'utf8') : undefined;
  fs.writeFileSync(macos, JSON.stringify({ identifier: 'io.github.motolies.mpdf.dev.a' }));
  assert.throws(
    () => main(['prepare', '3.0.0', '--dry-run'], context(root)),
    /Non-production Tauri runtime configuration: tauri\.macos\.conf\.json/,
  );
  if (macosBefore === undefined) fs.unlinkSync(macos);
  else fs.writeFileSync(macos, macosBefore);
  // Windows 설정(리소스만 있음)은 macOS 배포에 합쳐지지 않으므로 막지 않습니다
  fs.writeFileSync(
    path.join(root, 'src-tauri/tauri.windows.conf.json'),
    JSON.stringify({ bundle: { resources: { 'libs/win-x64/bin/pdfium.dll': 'pdfium.dll' } } }),
  );
  assert.equal(main(['prepare', '3.0.0', '--dry-run'], context(root)).dryRun, true);
  for (const file of ['.env', '.env.local', '.env.production.local']) {
    fs.writeFileSync(path.join(root, file), '# comment\nexport MPDF_RUNTIME_MODE=development\n');
    assert.throws(
      () => main(['prepare', '3.0.0', '--dry-run'], context(root)),
      (error) => error.message === `Runtime setting in environment file: ${file}`,
    );
    fs.unlinkSync(path.join(root, file));
  }
  for (const file of ['.env.example', '.env.sample'])
    fs.writeFileSync(path.join(root, file), 'MPDF_RUNTIME_MODE=development\n');
  assert.equal(main(['prepare', '3.0.0', '--dry-run'], context(root)).dryRun, true);
});

const DMG = 'mPDF_1.2.3_aarch64.dmg';
const ASSETS = [DMG, ARCHIVE, 'latest.json', 'manifest.json', 'SHA256SUMS'].sort();

/** 직전 릴리스가 올라간 원격과, 그 뒤 커밋 두 개를 태그·패키징까지 마친 로컬을 만듭니다. */
function publishable() {
  const root = fixture();
  git(root, 'branch', '-M', 'master');
  git(root, 'tag', '-a', 'v1.2.2', '-m', 'previous');
  const remote = fakeRemote(git(root, 'rev-parse', 'HEAD'));
  git(root, 'commit', '--allow-empty', '-qm', '첫 기능');
  git(root, 'commit', '--allow-empty', '-qm', '둘째 기능');
  main(['tag'], context(root));
  main(['macos'], context(root));
  return { root, remote, folder: path.join(root, 'release/v1.2.3') };
}

/** 게시를 한 번 실행해 결과(또는 오류)와 원격 쓰기·받는 쪽 확인의 순서를 돌려줍니다. 서명 키·플랫폼은 없습니다. */
function publish(root, remote, ...flags) {
  const ctx = context(root, { remote, identity: { status: 'missing' } });
  ctx.platform = 'linux';
  let result;
  let error;
  try {
    result = main(['publish', ...flags], ctx);
  } catch (caught) {
    error = caught;
  }
  const steps = ctx.calls.flatMap(({ program, args }) => {
    if (program === 'curl') return ['curl'];
    if (program === 'git' && args[0] === 'push') return ['push'];
    if (program === 'gh' && ['create', 'upload', 'edit'].includes(args[1])) return [args[1]];
    return [];
  });
  return { result, error, steps };
}

test('publish pushes, drafts, uploads, publishes, verifies and then records', () => {
  const { root, remote, folder } = publishable();
  fs.writeFileSync(path.join(folder, '.DS_Store'), 'finder');
  const { result, error, steps } = publish(root, remote);
  assert.ifError(error);
  assert.deepEqual(steps, ['push', 'create', 'upload', 'edit', 'curl', 'curl']);
  assert.equal(remote.release.title, '둘째 기능');
  assert.equal(remote.release.notes, '- 둘째 기능\n- 첫 기능\n');
  assert.deepEqual(remote.release.assets.map((asset) => asset.name).sort(), ASSETS);
  assert.equal(result.action, 'publish');
  assert.deepEqual(result.upload, ASSETS);
  const url = 'https://github.com/owner/repo/releases/tag/v1.2.3';
  assert.equal(result.url, url);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'published.json'), 'utf8')), {
    schemaVersion: 1,
    tag: 'v1.2.3',
    commit: git(root, 'rev-parse', 'HEAD'),
    url,
    publishedAt: '2026-01-02T03:04:05Z',
    assets: ASSETS.map((name) => ({
      name,
      sha256: createHash('sha256')
        .update(fs.readFileSync(path.join(folder, name)))
        .digest('hex'),
    })),
  });
  assert.deepEqual(
    fs
      .readdirSync(path.join(root, 'target/tmp'))
      .filter((name) => name.startsWith('release-notes-')),
    [],
  );
});

test('publish without a previous release tag notes only the HEAD commit', () => {
  const { root, remote } = publishable();
  git(root, 'tag', '-d', 'v1.2.2');
  assert.ifError(publish(root, remote).error);
  assert.equal(remote.release.notes, '- 둘째 기능\n');
});

test('publish dry-run reports the remaining work without any write', () => {
  const { root, remote, folder } = publishable();
  const fresh = publish(root, remote, '--dry-run');
  assert.ifError(fresh.error);
  assert.deepEqual(fresh.steps, []);
  const { push, createDraft, upload, skip } = fresh.result;
  assert.deepEqual(
    { push, createDraft, upload, skip },
    { push: true, createDraft: true, upload: ASSETS, skip: [] },
  );
  // 일부만 올라간 뒤에는 남은 파일만 할 일로 보입니다
  remote.fail = 'upload';
  assert.match(publish(root, remote).error.message, /upload failed/);
  const partial = publish(root, remote, '--dry-run');
  assert.deepEqual(partial.steps, []);
  assert.equal(partial.result.push, false);
  assert.equal(partial.result.createDraft, false);
  assert.deepEqual(partial.result.skip, ASSETS.slice(0, 1));
  assert.deepEqual(partial.result.upload, ASSETS.slice(1));
  assert.equal(fs.existsSync(path.join(folder, 'published.json')), false);
});

// 원격에는 반영됐지만 실패로 보고된 경우까지, 다음 실행은 원격 상태를 읽고 남은 일만 합니다.
for (const [step, remaining] of [
  ['push', ['create', 'upload', 'edit', 'curl', 'curl']],
  ['create', ['upload', 'edit', 'curl', 'curl']],
  ['upload', ['upload', 'edit', 'curl', 'curl']],
  ['edit', ['curl', 'curl']],
  ['curl', ['curl', 'curl']],
])
  test(`publish resumes after a failure at ${step}`, () => {
    const { root, remote, folder } = publishable();
    remote.fail = step;
    const failed = publish(root, remote);
    assert.match(failed.error.message, new RegExp(`${step} failed`));
    assert.equal(failed.steps.at(-1), step);
    assert.equal(fs.existsSync(path.join(folder, 'published.json')), false);
    const resumed = publish(root, remote);
    assert.ifError(resumed.error);
    assert.deepEqual(resumed.steps, remaining);
    if (step === 'upload') assert.deepEqual(resumed.result.upload, ASSETS.slice(1));
    assert.equal(remote.release.isDraft, false);
    assert.equal(fs.existsSync(path.join(folder, 'published.json')), true);
  });

test('publish accepts an identical published release and refuses a different one', () => {
  const { root, remote, folder } = publishable();
  assert.ifError(publish(root, remote).error);
  const again = publish(root, remote);
  assert.ifError(again.error);
  assert.deepEqual(again.steps, ['curl', 'curl']);
  assert.equal(again.result.alreadyPublished, true);
  fs.unlinkSync(path.join(folder, 'published.json'));
  const { assets } = remote.release;
  for (const changed of [
    assets.map((asset) => (asset.name === DMG ? { ...asset, digest: 'sha256:other' } : asset)),
    assets.slice(1),
    [...assets, { ...assets[0], name: 'extra.zip' }],
  ]) {
    remote.release.assets = changed;
    const refused = publish(root, remote);
    assert.match(refused.error.message, /already published with different assets/);
    assert.deepEqual(refused.steps, []);
  }
  assert.equal(fs.existsSync(path.join(folder, 'published.json')), false);
});

test('publish keeps the draft when uploaded assets do not match', () => {
  const { root, remote } = publishable();
  remote.corrupt = DMG;
  const { error, steps } = publish(root, remote);
  assert.match(error.message, /Uploaded assets do not match/);
  assert.deepEqual(steps, ['push', 'create', 'upload']);
  assert.equal(remote.release.isDraft, true);
});

test('publish does not record success when the latest download differs', () => {
  const { root, remote, folder } = publishable();
  for (const name of ['SHA256SUMS', 'latest.json']) {
    remote.latest = { [name]: 'older release' };
    assert.match(
      publish(root, remote).error.message,
      new RegExp(`latest release does not serve release/v1\\.2\\.3/${name}`),
    );
    assert.equal(fs.existsSync(path.join(folder, 'published.json')), false);
  }
});

// 업데이트 파일이 생기기 전에 만든 릴리스 폴더도 그대로 게시할 수 있습니다.
test('publish accepts a release folder without update files', () => {
  const { root, remote, folder } = publishable();
  const names = [ARCHIVE, 'latest.json'];
  for (const name of names) fs.unlinkSync(path.join(folder, name));
  const sums = path.join(folder, 'SHA256SUMS');
  // 옛 체크섬에는 정리한 앱 내부의 실행 파일도 남아 있습니다.
  fs.appendFileSync(sums, `${'a'.repeat(64)}  ${APP}/Contents/MacOS/${BINARY}\n`);
  const lines = fs.readFileSync(sums, 'utf8').split('\n');
  fs.writeFileSync(sums, lines.filter((line) => !names.includes(line.split('  ')[1])).join('\n'));
  const { error, steps } = publish(root, remote);
  assert.ifError(error);
  assert.deepEqual(steps, ['push', 'create', 'upload', 'edit', 'curl']);
});

// 게시된 릴리스의 태그가 원격에서 사라졌으면 다시 push 하지 않고 멈춥니다.
test('publish refuses a published release whose remote tag is missing', () => {
  const { root, remote } = publishable();
  assert.ifError(publish(root, remote).error);
  remote.tag = undefined;
  const { error, steps } = publish(root, remote);
  assert.match(error.message, /published but its remote tag is missing/);
  assert.deepEqual(steps, []);
});

test('publish stops before any write when the remote conflicts or cannot be read', () => {
  const { root, remote } = publishable();
  const unrelated = git(root, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
  const stray = { name: 'stray.zip', size: 1, state: 'uploaded', digest: 'sha256:1' };
  for (const [state, expected] of [
    [{ tag: 'f'.repeat(40) }, /different object/],
    [{ master: unrelated }, /not an ancestor/],
    [{ master: 'f'.repeat(40) }, /not available locally/],
    [{ fail: 'auth' }, /auth failed/],
    // 읽기 실패를 "릴리스 없음" 으로 보고 초안을 만들면 안 됩니다
    [{ fail: 'view' }, /view failed/],
    [{ url: 'https://example.com/owner/repo.git' }, /github\.com/],
    [{ release: { isDraft: true, assets: [stray] } }, /stray\.zip/],
  ]) {
    const { error, steps } = publish(root, { ...remote, ...state });
    assert.match(error.message, expected);
    assert.deepEqual(steps, []);
  }
});

test('publish requires the verified local release of HEAD on master', () => {
  const cases = [
    [({ folder }) => fs.appendFileSync(path.join(folder, DMG), 'x'), /does not match SHA256SUMS/],
    [({ folder }) => fs.writeFileSync(path.join(folder, 'key.pem'), 'x'), /not listed/],
    [({ folder }) => fs.rmSync(folder, { recursive: true }), /Missing release\/v1\.2\.3/],
    [({ root }) => git(root, 'branch', '-f', 'master', 'HEAD^'), /local master/],
    [
      ({ folder }) => {
        // 해시까지 맞춘 다른 커밋의 결과물도 거부합니다
        const file = path.join(folder, 'manifest.json');
        const before = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        const text = JSON.stringify({
          ...JSON.parse(fs.readFileSync(file, 'utf8')),
          commit: 'f'.repeat(40),
        });
        fs.writeFileSync(file, text);
        const sums = path.join(folder, 'SHA256SUMS');
        const next = createHash('sha256').update(text).digest('hex');
        fs.writeFileSync(sums, fs.readFileSync(sums, 'utf8').replace(before, next));
      },
      /manifest\.json commit/,
    ],
  ];
  for (const [change, expected] of cases) {
    const state = publishable();
    git(state.root, 'switch', '-qc', 'feature');
    change(state);
    const { error, steps } = publish(state.root, state.remote);
    assert.match(error.message, expected);
    assert.deepEqual(steps, []);
  }
});

test('origin URLs resolve to owner/repo without exposing credentials', () => {
  for (const url of [
    'https://github.com/owner/repo.git',
    'https://github.com/owner/repo',
    'https://token@github.com/owner/repo.git',
    'git@github.com:owner/repo.git',
    'ssh://git@github.com/owner/repo.git',
  ])
    assert.equal(githubRepository(url), 'owner/repo');
  assert.throws(
    () => githubRepository('https://secret-marker@example.com/owner/repo.git'),
    (error) => !error.message.includes('secret-marker'),
  );
});
