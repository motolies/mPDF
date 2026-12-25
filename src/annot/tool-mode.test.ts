import { describe, expect, it } from 'vitest';

import type { Tool } from './contract';
import {
  createsAnnotations,
  isReadOnlyTool,
  toolAfterCreate,
  toolAfterExtract,
  toolAfterRestChange,
  toolCursor,
  toolForSelecting,
  toolMode,
} from './tool-mode';

const DRAWING: readonly Tool[] = ['highlight', 'underline', 'strikeout', 'freeText', 'square', 'circle', 'line', 'arrow', 'ink', 'note'];

describe('도구의 동작 갈래', () => {
  it('손·선택·꺼내기는 각자의 갈래이고, 지우개를 포함한 나머지는 그리기입니다', () => {
    expect(toolMode('hand')).toBe('hand');
    expect(toolMode('select')).toBe('select');
    expect(toolMode('extract')).toBe('extract');
    expect(toolMode('eraser')).toBe('draw');
    for (const tool of DRAWING) expect(toolMode(tool)).toBe('draw');
  });

  it('주석을 만드는 도구는 손·선택·지우개·꺼내기를 뺀 나머지입니다', () => {
    expect(createsAnnotations('hand')).toBe(false);
    expect(createsAnnotations('select')).toBe(false);
    expect(createsAnnotations('eraser')).toBe(false);
    expect(createsAnnotations('extract')).toBe(false);
    for (const tool of DRAWING) expect(createsAnnotations(tool)).toBe(true);
  });

  it('주석을 건드리지 않는 도구는 손과 꺼내기뿐입니다', () => {
    expect(isReadOnlyTool('hand')).toBe(true);
    expect(isReadOnlyTool('extract')).toBe(true);
    expect(isReadOnlyTool('select')).toBe(false);
    expect(isReadOnlyTool('eraser')).toBe(false);
    for (const tool of DRAWING) expect(isReadOnlyTool(tool)).toBe(false);
  });
});

describe('도구 전환 규칙', () => {
  it('주석을 만든 뒤에는 유지 모드가 아니면 쉬는 도구로 돌아가고, 손·선택·지우개는 그대로입니다', () => {
    expect(toolAfterCreate('square', false, 'hand')).toBe('hand');
    expect(toolAfterCreate('note', false, 'select')).toBe('select');
    expect(toolAfterCreate('square', true, 'hand')).toBe('square');
    expect(toolAfterCreate('eraser', false, 'hand')).toBe('eraser');
    expect(toolAfterCreate('select', false, 'hand')).toBe('select');
    expect(toolAfterCreate('hand', false, 'select')).toBe('hand');
    // 꺼내기는 주석을 만들지 않으므로 이 규칙과 무관합니다(복사한 뒤의 규칙은 toolAfterExtract).
    expect(toolAfterCreate('extract', false, 'hand')).toBe('extract');
  });

  it('한 번 꺼낸 뒤에는 유지 모드가 아니면 쉬는 도구로 돌아가고, 유지 모드면 꺼내기 도구에 머뭅니다', () => {
    expect(toolAfterExtract(false, 'hand')).toBe('hand');
    expect(toolAfterExtract(false, 'select')).toBe('select');
    expect(toolAfterExtract(true, 'hand')).toBe('extract');
  });

  it('고르거나 편집하려 하면 손·꺼내기 도구만 선택 도구로 바뀝니다', () => {
    expect(toolForSelecting('hand')).toBe('select');
    expect(toolForSelecting('extract')).toBe('select');
    expect(toolForSelecting('select')).toBe('select');
    expect(toolForSelecting('square')).toBe('square');
    expect(toolForSelecting('eraser')).toBe('eraser');
  });

  it('쉬는 도구가 바뀌면 지금 도구가 예전 쉬는 도구였을 때만 따라 바뀝니다', () => {
    expect(toolAfterRestChange('hand', 'hand', 'select')).toBe('select');
    expect(toolAfterRestChange('select', 'select', 'hand')).toBe('hand');
    expect(toolAfterRestChange('select', 'hand', 'select')).toBe('select');
    expect(toolAfterRestChange('ink', 'hand', 'select')).toBe('ink');
  });
});

describe('오버레이 커서', () => {
  it('손·선택 도구는 커서를 정하지 않아 뷰어·끌기 대상의 커서가 보입니다', () => {
    expect(toolCursor('hand', true, 'text')).toBeUndefined();
    expect(toolCursor('hand', false, 'text')).toBeUndefined();
    expect(toolCursor('select', true, 'text')).toBeUndefined();
  });

  it('글자 도구는 글자 유무, 지우개는 따로 그리는 원, 나머지는 십자 커서입니다', () => {
    expect(toolCursor('highlight', true, 'text')).toBe('text');
    expect(toolCursor('highlight', false, 'text')).toBe('crosshair');
    expect(toolCursor('extract', true, 'text')).toBe('text');
    expect(toolCursor('extract', false, 'text')).toBe('crosshair');
    expect(toolCursor('underline', false, 'text')).toBe('not-allowed');
    expect(toolCursor('eraser', true, 'text')).toBe('none');
    expect(toolCursor('square', true, 'text')).toBe('crosshair');
  });

  it('자유롭게 긋는 형광펜은 글자 유무와 관계없이 십자 커서이고, 다른 도구는 방식의 영향을 받지 않습니다', () => {
    expect(toolCursor('highlight', true, 'free')).toBe('crosshair');
    expect(toolCursor('highlight', false, 'free')).toBe('crosshair');
    expect(toolCursor('underline', true, 'free')).toBe('text');
    expect(toolCursor('extract', true, 'free')).toBe('text');
  });
});
