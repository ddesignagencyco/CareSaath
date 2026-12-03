import { describe, expect, it } from 'vitest';
import { sanitizeEditorialHtml } from './editorial.module.js';

describe('sanitizeEditorialHtml', () => {
  it('strips script, iframe, svg tags, inline handlers, and javascript URIs', () => {
    const dirty =
      '<h2>Title</h2><script>alert(1)</script><iframe src="https://evil.test"></iframe><svg onload="alert(2)"></svg><p onclick="evil()">Text</p><a href="javascript:alert(3)">Link</a>';
    const clean = sanitizeEditorialHtml(dirty);
    expect(clean).toContain('<h2>Title</h2>');
    expect(clean).toContain('<p>Text</p>');
    expect(clean).not.toMatch(/<script|<iframe|<svg|onclick|onload|javascript:/i);
  });
});
