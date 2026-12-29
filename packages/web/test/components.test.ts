import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { summarizeJson } from '../src/api';
import { Markdown } from '../src/components/Markdown';

describe('@crw2/web helpers', () => {
  it('summarizes JSON shapes for collapsed previews', () => {
    expect(summarizeJson(null)).toBe('null');
    expect(summarizeJson(undefined)).toBe('undefined');
    expect(summarizeJson([1, 2, 3])).toBe('array[3]');
    expect(summarizeJson({ a: 1, b: 2 })).toBe('{ a, b }');
    expect(summarizeJson('x'.repeat(120))).toContain('…');
    expect(summarizeJson(42)).toBe('42');
  });

  it('renders safe Markdown and strips raw HTML/scripts', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        children:
          '# 标题\n\n**粗体** 与 `code`\n\n<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[链接](https://example.com)',
      }),
    );
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});
