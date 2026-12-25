import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Vitest 실행의 캐시를 checkout 안 프로세스별 경로(`target/tests/<PID>/<project>`)로 나눕니다. */
export function testCacheDir(project: string): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  return path.join(root, 'target', 'tests', String(process.pid), project);
}
