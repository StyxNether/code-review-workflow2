import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { JsonView } from '../src/components/JsonView';
import {
  JSON_VIEW_PREVIEW_LIMIT,
  formatJsonValue,
  truncateJsonPreview,
} from '../src/json-preview';

describe('json preview helpers', () => {
  it('formats values and falls back safely', () => {
    expect(formatJsonValue({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatJsonValue('raw text')).toBe('raw text');
    expect(formatJsonValue(undefined)).toBe('null');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(typeof formatJsonValue(circular)).toBe('string');
  });

  it('truncates oversized previews and reports both sizes', () => {
    const preview = truncateJsonPreview('abcdefghij', 4);
    expect(preview).toEqual({ text: 'abcd', truncated: true, totalChars: 10, shownChars: 4 });
    expect(truncateJsonPreview('abc', 4)).toEqual({
      text: 'abc',
      truncated: false,
      totalChars: 3,
      shownChars: 3,
    });
    expect(truncateJsonPreview('abcdef', Number.POSITIVE_INFINITY)).toEqual({
      text: 'abcdef',
      truncated: false,
      totalChars: 6,
      shownChars: 6,
    });
  });
});

describe('JsonView rendering (SSR)', () => {
  it('is lazy: collapsed views do not stringify their payload', () => {
    const toJSON = vi.fn(() => ({ rendered: true }));
    const html = renderToStaticMarkup(
      createElement(JsonView, { value: { toJSON }, label: '载荷', testId: 'payload' }),
    );
    expect(toJSON).not.toHaveBeenCalled();
    expect(html).not.toContain('"rendered": true');
    expect(html).toContain('data-testid="payload"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="展开 载荷"');
    const controls = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(controls).toBeDefined();
    expect(html).toContain(`id="${controls}"`);
    expect(html).toMatch(new RegExp(`<pre[^>]*id="${controls}"[^>]*hidden=""`));
  });

  it('formats once expanded and exposes distinguishable toggle labels', () => {
    const toJSON = vi.fn(() => ({ rendered: true }));
    const html = renderToStaticMarkup(
      createElement(JsonView, { value: { toJSON }, label: '审批载荷', defaultOpen: true }),
    );
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(html).toContain('&quot;rendered&quot;: true');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="折叠 审批载荷"');
    expect(html).not.toContain('data-testid="json-view-truncated"');
  });

  it('uses a generic label when none is supplied', () => {
    const html = renderToStaticMarkup(createElement(JsonView, { value: 1 }));
    expect(html).toContain('aria-label="展开 JSON 内容"');
  });

  it('truncates oversized expanded content with a show-all hint', () => {
    const large = 'x'.repeat(JSON_VIEW_PREVIEW_LIMIT + 25);
    const html = renderToStaticMarkup(
      createElement(JsonView, { value: large, label: '大内容', defaultOpen: true }),
    );
    expect(html).toContain('data-testid="json-view-truncated"');
    expect(html).toContain(`共 ${large.length} 字符`);
    expect(html).toContain(`前 ${JSON_VIEW_PREVIEW_LIMIT} 字符`);
    expect(html).toContain('data-testid="json-view-show-all"');
    expect(html).toContain('显示全部');
  });
});
