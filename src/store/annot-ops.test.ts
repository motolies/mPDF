import { describe, expect, it } from 'vitest';

import type { AnnotOp, Annotation } from '../ipc';
import { applyOpsToPages, overlayPage, prepareCommit } from './annot-ops';

/** 시험용 주석을 만듭니다. */
function annot(id: string, page = 0, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 0, bottom: 0, right: 10, top: 10 },
    quads: [],
    points: [],
    style: { color: '#e03131', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
    contents: '',
    textLines: [],
    modified: '2026-01-01T00:00:00Z',
    foreign: false,
    ...overrides,
  };
}

describe('overlayPage', () => {
  it('저장된 쪽 위에 create·update·delete 를 순서대로 겹치고, 제자리 교체로 그리는 순서를 지킵니다', () => {
    const base = [annot('a'), annot('b'), annot('c')];
    const ops: AnnotOp[] = [
      { type: 'update', annotation: annot('b', 0, { contents: '바뀜' }) },
      { type: 'delete', id: 'a', page: 0 },
      { type: 'create', annotation: annot('d') },
      { type: 'create', annotation: annot('elsewhere', 3) },
    ];
    const result = overlayPage(0, base, ops);
    expect(result.map((item) => item.id)).toEqual(['b', 'c', 'd']);
    expect(result[0]?.contents).toBe('바뀜');
    expect(base.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('같은 연산을 이미 반영된 상태에 다시 겹쳐도 결과가 같습니다(멱등)', () => {
    const ops: AnnotOp[] = [
      { type: 'create', annotation: annot('n') },
      { type: 'update', annotation: annot('n', 0, { contents: 'x' }) },
      { type: 'delete', id: 'old', page: 0 },
    ];
    const once = overlayPage(0, [annot('old')], ops);
    const twice = overlayPage(0, once, ops);
    expect(twice).toEqual(once);
  });

  it('다른 쪽으로 옮겨 간 update 는 원래 쪽에서 빠지고 새 쪽에 들어갑니다', () => {
    const pages = new Map([
      [0, [annot('m', 0)]],
      [1, [annot('x', 1)]],
    ]);
    const next = applyOpsToPages(pages, [{ type: 'update', annotation: annot('m', 1) }]);
    expect(next.get(0)?.map((item) => item.id)).toEqual([]);
    expect(next.get(1)?.map((item) => item.id)).toEqual(['x', 'm']);
  });

  it('읽지 않은 쪽은 건드리지 않습니다', () => {
    const next = applyOpsToPages(new Map([[0, []]]), [{ type: 'create', annotation: annot('z', 5) }]);
    expect(next.has(5)).toBe(false);
  });
});

describe('prepareCommit (되돌림 연산 계산)', () => {
  const now = '2026-12-24T09:00:00.000Z';
  const existing = new Map<string, Annotation>([
    ['mine', annot('mine', 2, { contents: '원래' })],
    ['theirs', annot('theirs', 2, { foreign: true })],
  ]);
  const current = (id: string) => existing.get(id) ?? null;

  it('create 의 되돌림은 delete 이고, modified 를 채우며 foreign 은 false 로 만듭니다', () => {
    const result = prepareCommit(current, [{ type: 'create', annotation: annot('new', 1, { foreign: true }) }], now);
    expect(result.forward).toEqual([{ type: 'create', annotation: annot('new', 1, { foreign: false, modified: now }) }]);
    expect(result.inverse).toEqual([{ type: 'delete', id: 'new', page: 1 }]);
  });

  it('update 의 되돌림은 직전 모습으로의 update 입니다', () => {
    const changed = annot('mine', 2, { contents: '새 내용' });
    const result = prepareCommit(current, [{ type: 'update', annotation: changed }], now);
    expect(result.forward).toEqual([{ type: 'update', annotation: { ...changed, modified: now } }]);
    expect(result.inverse).toEqual([{ type: 'update', annotation: existing.get('mine') }]);
  });

  it('delete 의 되돌림은 직전 모습의 create 이고, 페이지는 지금 주석에서 가져옵니다', () => {
    const result = prepareCommit(current, [{ type: 'delete', id: 'mine', page: 99 }], now);
    expect(result.forward).toEqual([{ type: 'delete', id: 'mine', page: 2 }]);
    expect(result.inverse).toEqual([{ type: 'create', annotation: existing.get('mine') }]);
  });

  it('여러 연산은 앞 연산의 결과를 보며 계산하고, 되돌림은 역순입니다', () => {
    const first = annot('mine', 2, { contents: '1차' });
    const second = annot('mine', 2, { contents: '2차' });
    const result = prepareCommit(
      current,
      [
        { type: 'update', annotation: first },
        { type: 'update', annotation: second },
        { type: 'create', annotation: annot('k') },
      ],
      now,
    );
    expect(result.inverse).toEqual([
      { type: 'delete', id: 'k', page: 0 },
      { type: 'update', annotation: { ...first, modified: now } },
      { type: 'update', annotation: existing.get('mine') },
    ]);
  });

  it('읽기 전용·없는 주석을 바꾸는 연산과 이미 있는 id 의 create 는 거릅니다', () => {
    const result = prepareCommit(
      current,
      [
        { type: 'update', annotation: annot('theirs', 2, { contents: '수정 시도' }) },
        { type: 'delete', id: 'theirs', page: 2 },
        { type: 'update', annotation: annot('ghost') },
        { type: 'create', annotation: annot('mine', 2) },
      ],
      now,
    );
    expect(result.forward).toEqual([]);
    expect(result.inverse).toEqual([]);
    expect(result.skipped.map((item) => item.reason)).toEqual([
      '읽기 전용 주석입니다',
      '읽기 전용 주석입니다',
      '없는 주석입니다',
      '이미 있는 주석 id 입니다',
    ]);
  });
});
