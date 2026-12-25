// 주석 연산의 순수 계산입니다(스토어 상태와 무관하게 시험할 수 있도록 분리).
// - 쪽 겹치기: 파일에 저장된 쪽 주석 위에 미저장 연산을 순서대로 적용합니다.
// - 되돌림 연산: commit 할 연산마다 그 직전 상태로 되돌리는 연산을 계산합니다.
// 연산은 id 기준으로 멱등입니다(create·update 는 같은 id 를 교체, delete 는 제거). 그래서 이미 반영된
// 파일 상태 위에 같은 연산을 다시 겹쳐도 결과가 같습니다.
import type { AnnotOp, Annotation } from '../ipc';

/** 연산이 가리키는 주석 id 입니다. */
export function opId(op: AnnotOp): string {
  return op.type === 'delete' ? op.id : op.annotation.id;
}

/**
 * 한 쪽의 주석 목록에 연산을 순서대로 적용한 결과를 돌려줍니다(입력은 바꾸지 않음).
 * - create/update: 그 쪽의 주석이면 같은 id 를 제자리에서 바꾸고, 없으면 맨 뒤(맨 위)에 넣습니다.
 *   다른 쪽으로 옮겨 간 update 면 이 쪽에서 뺍니다.
 * - delete: 같은 id 를 뺍니다.
 */
export function overlayPage(page: number, base: readonly Annotation[], ops: readonly AnnotOp[]): Annotation[] {
  let list: Annotation[] = [...base];
  for (const op of ops) {
    const id = opId(op);
    const index = list.findIndex((annotation) => annotation.id === id);
    if (op.type === 'delete') {
      if (index >= 0) list = [...list.slice(0, index), ...list.slice(index + 1)];
      continue;
    }
    const annotation = op.annotation;
    if (annotation.page !== page) {
      if (index >= 0) list = [...list.slice(0, index), ...list.slice(index + 1)];
    } else if (index >= 0) {
      list = [...list.slice(0, index), annotation, ...list.slice(index + 1)];
    } else {
      list = [...list, annotation];
    }
  }
  return list;
}

/**
 * 읽어 둔 쪽들에 연산을 적용한 새 쪽 표를 돌려줍니다. 읽지 않은 쪽은 건드리지 않습니다
 * (그 쪽을 나중에 읽을 때 미저장 연산을 다시 겹칩니다).
 */
export function applyOpsToPages(
  byPage: ReadonlyMap<number, readonly Annotation[]>,
  ops: readonly AnnotOp[],
): Map<number, readonly Annotation[]> {
  const next = new Map(byPage);
  if (ops.length === 0) return next;
  const ids = new Set(ops.map(opId));
  const touched = new Set<number>();
  for (const op of ops) if (op.type !== 'delete') touched.add(op.annotation.page);
  for (const [page, list] of byPage) if (list.some((annotation) => ids.has(annotation.id))) touched.add(page);
  for (const page of touched) {
    const list = byPage.get(page);
    if (list) next.set(page, overlayPage(page, list, ops));
  }
  return next;
}

/** 읽어 둔 쪽들에서 id 로 주석을 찾습니다. */
export function findAnnotation(
  byPage: ReadonlyMap<number, readonly Annotation[]>,
  id: string,
): Annotation | null {
  for (const list of byPage.values()) {
    const found = list.find((annotation) => annotation.id === id);
    if (found) return found;
  }
  return null;
}

/** commit 할 연산과 그 되돌림 연산입니다. */
export interface PreparedCommit {
  /** 실제로 적용할 연산입니다(읽기 전용 주석·알 수 없는 주석을 바꾸는 연산은 빠짐). */
  forward: AnnotOp[];
  /** forward 를 되돌리는 연산입니다. 적용 순서대로 들어 있습니다(forward 의 역순). */
  inverse: AnnotOp[];
  /** 걸러 낸 연산과 그 이유입니다(기록용). */
  skipped: Array<{ op: AnnotOp; reason: string }>;
}

/**
 * commit 할 연산을 걸러 내고 되돌림 연산을 계산합니다.
 * - create: 이미 있는 id 면 거릅니다. 되돌림은 delete 입니다. `foreign` 은 항상 false 로 만듭니다.
 * - update: 지금 주석이 없거나 읽기 전용이면 거릅니다. 되돌림은 직전 모습으로의 update 입니다.
 * - delete: 지금 주석이 없거나 읽기 전용이면 거릅니다. 되돌림은 직전 모습의 create 입니다.
 * 한 번의 commit 안에서 앞 연산의 결과를 뒤 연산이 보도록 차례로 계산합니다.
 * create·update 의 `modified` 는 `now` 로 채웁니다.
 */
export function prepareCommit(
  current: (id: string) => Annotation | null,
  ops: readonly AnnotOp[],
  now: string,
): PreparedCommit {
  const local = new Map<string, Annotation | null>();
  const lookup = (id: string) => (local.has(id) ? (local.get(id) ?? null) : current(id));
  const forward: AnnotOp[] = [];
  const inverse: AnnotOp[] = [];
  const skipped: PreparedCommit['skipped'] = [];

  for (const op of ops) {
    if (op.type === 'create') {
      if (lookup(op.annotation.id)) {
        skipped.push({ op, reason: '이미 있는 주석 id 입니다' });
        continue;
      }
      const annotation: Annotation = { ...op.annotation, foreign: false, modified: now };
      forward.push({ type: 'create', annotation });
      inverse.unshift({ type: 'delete', id: annotation.id, page: annotation.page });
      local.set(annotation.id, annotation);
    } else if (op.type === 'update') {
      const previous = lookup(op.annotation.id);
      if (!previous) {
        skipped.push({ op, reason: '없는 주석입니다' });
        continue;
      }
      if (previous.foreign) {
        skipped.push({ op, reason: '읽기 전용 주석입니다' });
        continue;
      }
      const annotation: Annotation = { ...op.annotation, foreign: false, modified: now };
      forward.push({ type: 'update', annotation });
      inverse.unshift({ type: 'update', annotation: previous });
      local.set(annotation.id, annotation);
    } else {
      const previous = lookup(op.id);
      if (!previous) {
        skipped.push({ op, reason: '없는 주석입니다' });
        continue;
      }
      if (previous.foreign) {
        skipped.push({ op, reason: '읽기 전용 주석입니다' });
        continue;
      }
      forward.push({ type: 'delete', id: previous.id, page: previous.page });
      inverse.unshift({ type: 'create', annotation: previous });
      local.set(previous.id, null);
    }
  }
  return { forward, inverse, skipped };
}
