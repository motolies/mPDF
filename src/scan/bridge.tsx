import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { registerCommand } from '../chrome/commands';
import { useEffect, useState } from 'react';
import { useDocsStore, selectActiveTab } from '../store';

export const command = <T,>(action: string, data: unknown = {}) => invoke<T>('scan_command', { action, data });
export function openScan(quick = false, empty = false) {
  const docs = useDocsStore.getState();
  const tab = empty ? null : selectActiveTab(docs);
  if (!isTauri()) {
    docs.pushNotice('북스캔은 데스크톱 앱에서 사용할 수 있습니다.');
    return;
  }
  void invoke('scan_open', { path: tab?.doc.path ?? null, quick }).catch((e) =>
    docs.pushNotice('북스캔 창 열기 실패', e),
  );
}
interface Status {
  phase: string;
  ocrDone: number;
  total: number;
  done: number;
  elapsed: number;
  stageSeconds: number;
  paused: boolean;
}
export function useProgress() {
  const [status, set] = useState<Status | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    const off = listen<Status | null>('mpdf://scan-progress', (e) => set(e.payload));
    void off.then(() => invoke<Status | null>('scan_status')).then(set);
    return () => {
      void off.then((f) => f());
    };
  }, []);
  return status;
}
export function ScanBadge() {
  const s = useProgress();
  useEffect(
    () =>
      registerCommand('scan', () => {
        openScan();
        return true;
      }),
    [],
  );
  return s ? (
    <button tabIndex={-1} onClick={() => openScan(false, true)}>
      {s.phase} {Math.floor((s.done * 100) / (s.total || 1))}% ↗
    </button>
  ) : null;
}
