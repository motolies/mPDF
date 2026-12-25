import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

export const PRODUCTION_ID = 'io.github.motolies.mpdf';

/**
 * 정규화한 checkout 경로(UTF-8)의 SHA-256 16진수 앞 16자를 워크트리 ID 로 씁니다.
 * Rust 쪽(`src-tauri/src/runtime_profile.rs` 의 `worktree_id`)이 같은 규칙으로 계산하므로 함께 바꿉니다.
 */
export function worktreeIdOf(root) {
  return createHash('sha256').update(root).digest('hex').slice(0, 16);
}

/** 개발 앱 ID 의 SHA-256 앞 16바이트를 WebKit 저장소 ID 로 씁니다(Rust 의 `data_store_identifier` 와 같습니다). */
export function dataStoreIdentifierOf(identifier) {
  return [...createHash('sha256').update(identifier).digest().subarray(0, 16)];
}

/**
 * 실제 checkout 경로로 개발 실행의 식별자를 만들어 브랜치 변경과 심볼릭 링크에 영향받지 않게 합니다.
 * 같은 값을 Rust 쪽(`src-tauri/src/runtime_profile.rs`)도 계산합니다. Rust 의 canonicalize 처럼 OS realpath 를
 * 써서, 대소문자를 가리지 않는 볼륨에서 다른 대소문자로 들어와도 디스크에 적힌 경로로 같은 ID 를 얻습니다.
 */
export function runtimeProfile(checkout) {
  const root = fs.realpathSync.native(checkout);
  const worktreeId = worktreeIdOf(root);
  const identifier = `${PRODUCTION_ID}.dev.${worktreeId}`;
  return {
    root,
    kind: 'development',
    id: worktreeId,
    worktreeId,
    title: `mPDF Dev · ${path.basename(root)}`,
    identifier,
    runtimeRoot: path.join(root, 'target/runtime', worktreeId),
    artifactRoot: path.join(root, 'target/dev', worktreeId),
    dataStoreIdentifier: dataStoreIdentifierOf(identifier),
  };
}

/** 설정을 원자적으로 교체해 중단 중 생긴 불완전한 JSON 을 다음 실행에서 읽지 않게 합니다. */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** 파일이 없을 때만 초기값을 쓰고, 읽기 오류와 손상된 파일은 호출자에게 넘깁니다. */
export function readJson(file, initial) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return initial;
    throw error;
  }
}

/** 같은 checkout 의 개발 실행을 원자적 디렉터리 생성으로 잠급니다. */
export function acquireLock(profile) {
  const directory = path.join(profile.runtimeRoot, 'launcher.lock');
  const metadata = path.join(directory, 'owner.json');
  const token = randomUUID();
  fs.mkdirSync(profile.runtimeRoot, { recursive: true });
  try {
    fs.mkdirSync(directory);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = readJson(metadata, {});
    throw new Error(
      `This checkout already has a launcher lock (PID ${owner.pid ?? 'unknown'}${owner.url ? `, ${owner.url}` : ''}). If that launcher has stopped, remove ${directory}.`,
    );
  }
  try {
    writeJson(metadata, { pid: process.pid, token, kind: profile.kind });
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    update(url) {
      writeJson(metadata, { pid: process.pid, token, kind: profile.kind, url });
    },
    release() {
      if (readJson(metadata, {}).token === token)
        fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** 외부 Cargo 경로를 덮어써 각 checkout 의 산출물을 그 checkout 의 `target/` 안에 둡니다. */
export function developmentEnvironment(profile, environment = process.env) {
  const env = {
    ...environment,
    MPDF_RUNTIME_MODE: profile.kind,
    MPDF_CHECKOUT_ROOT: profile.root,
    MPDF_WORKTREE_ID: profile.worktreeId,
    MPDF_RUNTIME_ROOT: profile.runtimeRoot,
    CARGO_TARGET_DIR: path.join(profile.artifactRoot, 'cargo'),
    VITE_MPDF_RUNTIME_MODE: profile.kind,
    VITE_MPDF_RUNTIME_TITLE: profile.title,
  };
  delete env.TAURI_CONFIG;
  return env;
}

/** CSP 지시문 값(문자열 또는 목록)에 아직 없는 출처만 덧붙여 공백으로 이은 문자열로 돌려줍니다. */
function withSources(value, sources) {
  const current = Array.isArray(value) ? [...value] : (value ?? '').split(/\s+/).filter(Boolean);
  for (const source of sources) if (!current.includes(source)) current.push(source);
  return current.join(' ');
}

/**
 * 배포 CSP(지시문별 객체)를 바탕으로 개발 CSP 를 만듭니다.
 * 실제 바인딩된 개발 서버 주소와 HMR 웹소켓을 `connect-src` 에, React 새로 고침의 인라인 스크립트를 위해
 * `'unsafe-inline'` 을 `script-src` 에 더합니다. 다른 지시문은 배포 값 그대로 둡니다.
 */
export function developmentCsp(csp, url) {
  if (!csp || typeof csp !== 'object' || Array.isArray(csp))
    throw new Error('Expected app.security.csp in src-tauri/tauri.conf.json to be a directive object.');
  const websocket = url.replace(/^http:/, 'ws:');
  return {
    ...csp,
    'script-src': withSources(csp['script-src'], ["'self'", "'unsafe-inline'"]),
    'connect-src': withSources(csp['connect-src'], [url, websocket]),
  };
}

/**
 * 실제 바인딩된 서버 주소를 Tauri 와 CSP 에 한 번에 넘깁니다.
 * WebKit 저장소 ID 는 Rust 쪽이 창을 만들기 전에 `profileIdentifier` 로 적용합니다. 설정 매크로에 넘기면 Tauri 가
 * 고정 배열 대신 Vec 을 생성하므로, 폐기 예정인 옛 이름 `dataStoreIdentifier` 와 함께 창 설정에서 뺍니다.
 */
export function tauriConfiguration(profile, url, base) {
  return {
    identifier: profile.identifier,
    productName: 'mPDF Dev',
    build: { beforeDevCommand: '', devUrl: url },
    app: {
      windows: base.app.windows.map((window) => ({
        ...window,
        title: profile.title,
        dataStoreIdentifier: undefined,
        profileIdentifier: undefined,
      })),
      security: {
        devCsp: developmentCsp(base.app.security?.csp, url),
      },
    },
  };
}
