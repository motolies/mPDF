import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  acquireLock,
  developmentEnvironment,
  readJson,
  runtimeProfile,
  tauriConfiguration,
  writeJson,
} from './dev-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'Usage: dev.mjs [--web | [--release] [--no-watch] [-- <cargo/app arguments>]]';

/** HTTP 서버를 직접 바인딩하고, 포트가 점유돼 있으면 다음 포트를 시도합니다. */
async function bindServer(server, preferred) {
  let port = preferred;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const failed = (error) => {
          server.off('listening', listening);
          reject(error);
        };
        const listening = () => {
          server.off('error', failed);
          resolve();
        };
        server.once('error', failed);
        server.once('listening', listening);
        server.listen(port, '127.0.0.1');
      });
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      port = port < 65535 ? port + 1 : 0;
    }
  }
}

/**
 * Vite 미들웨어와 HMR 을 같은 서버에 올리고 종료 책임은 런처에만 둡니다.
 * 저장소 루트의 `index.html` 과 `vite.config.ts` 를 쓰며, Vite 캐시는 checkout 별 `target/dev/<ID>/vite` 에 둡니다.
 */
export async function startServer(profile, options = {}) {
  const portFile = path.join(profile.runtimeRoot, 'last-port.json');
  const previous = readJson(portFile, null);
  const preferred =
    Number.isInteger(previous) && previous >= 1024 && previous < 65535
      ? previous
      : 1420 + (Number.parseInt(profile.worktreeId.slice(0, 4), 16) % 20000);
  const environment = developmentEnvironment(profile, options.env);
  const httpServer = http.createServer();
  const vite = await createServer({
    root: profile.root,
    configFile: options.configFile ?? path.join(profile.root, 'vite.config.ts'),
    cacheDir: path.join(profile.artifactRoot, 'vite'),
    define: Object.fromEntries(
      Object.entries(environment)
        .filter(([key]) => key.startsWith('VITE_MPDF_'))
        .map(([key, value]) => [`import.meta.env.${key}`, JSON.stringify(value)]),
    ),
    server: {
      host: '127.0.0.1',
      middlewareMode: true,
      ws: { server: httpServer, host: '127.0.0.1' },
      cors: false,
    },
  });
  httpServer.on('request', (request, response) => vite.middlewares(request, response));
  let closing;
  const server = {
    ...vite,
    httpServer,
    close() {
      closing ??= (async () => {
        const stopped = new Promise((resolve, reject) => {
          httpServer.close((error) =>
            error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve(),
          );
        });
        await vite.close();
        await stopped;
      })();
      return closing;
    },
  };
  try {
    await bindServer(httpServer, preferred);
    const address = httpServer.address();
    if (!address || typeof address === 'string') throw new Error('Vite did not bind a TCP port.');
    const url = `http://127.0.0.1:${address.port}`;
    writeJson(portFile, address.port);
    return { server, url, environment };
  } catch (error) {
    await server.close();
    throw error;
  }
}

/** 런처가 만든 프로세스 그룹을 정리하며, 리더가 끝난 뒤 남은 자식도 함께 회수합니다. */
async function stopChild(child) {
  if (!child?.pid) return;
  const signal = (name) => {
    try {
      if (process.platform === 'win32') child.kill(name);
      else process.kill(-child.pid, name);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  signal('SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    let timeout;
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, 4000);
      }),
    ]);
    clearTimeout(timeout);
  }
  signal('SIGKILL');
}

/**
 * 웹 서버·네이티브 자식·잠금을 하나의 수명으로 관리하며 같은 checkout 의 중복 개발 실행을 막습니다.
 * `--web` 은 Tauri 없이 Vite 만 띄웁니다. 브라우저에는 Tauri 가 없으므로 화면이 목 백엔드(`src/ipc/mock.ts`)로 뜹니다.
 */
export async function main(args = process.argv.slice(2), options = {}) {
  const root = options.root ?? ROOT;
  if (args.includes('--direct'))
    throw new Error(
      'Use pnpm dev (or pnpm dev --release) so Vite binds before Tauri receives its isolated runtime configuration.',
    );
  const separator = args.indexOf('--');
  const flags = separator < 0 ? args : args.slice(0, separator);
  const forwarded = separator < 0 ? [] : args.slice(separator);
  const web = flags.includes('--web');
  const nativeFlags = flags.filter((arg) => arg !== '--web');
  if (nativeFlags.some((arg) => !['--release', '--no-watch'].includes(arg))) throw new Error(USAGE);
  // --web 은 Tauri 를 띄우지 않으므로 네이티브 인자와 함께 쓸 수 없습니다
  if (web && (nativeFlags.length > 0 || forwarded.length > 0)) throw new Error(USAGE);
  const nativeArgs = [...nativeFlags, ...forwarded];
  const profile = runtimeProfile(root);
  const lock = acquireLock(profile);
  let server;
  let child;
  let finishing;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const finish = (exitCode = 0) => {
    finishing ??= (async () => {
      try {
        await stopChild(child);
      } finally {
        try {
          await server?.close();
        } finally {
          lock.release();
          resolveDone(exitCode);
        }
      }
    })();
    return finishing;
  };
  const interrupt = () => {
    void finish(130);
  };
  const terminate = () => {
    void finish(143);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const started = await startServer(profile, { ...options.serverOptions });
    server = started.server;
    if (finishing) {
      await server.close();
      return await done;
    }
    lock.update(started.url);
    console.log(`${profile.title}: ${started.url}\nRuntime: ${profile.runtimeRoot}`);
    // 브라우저 미리보기는 서버만 띄우고 종료 신호를 기다립니다
    if (web) return await done;
    const base = readJson(path.join(root, 'src-tauri/tauri.conf.json'));
    child = (options.spawn ?? spawn)(
      'pnpm',
      [
        'tauri',
        'dev',
        '--config',
        JSON.stringify(tauriConfiguration(profile, started.url, base)),
        ...nativeArgs,
      ],
      {
        cwd: root,
        env: started.environment,
        stdio: 'inherit',
        detached: process.platform !== 'win32',
      },
    );
    child.once('error', (error) => {
      console.error(error.message);
      void finish(1);
    });
    child.once('exit', (code) => {
      void finish(code ?? 1);
    });
    return await done;
  } catch (error) {
    await finish(1);
    throw error;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
