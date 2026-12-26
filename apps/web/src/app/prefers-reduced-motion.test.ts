import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * B21 · `prefers-reduced-motion`. tokens.css must switch all transitions and animations
 * to near-zero when the user requests reduced motion, so nothing moves unexpectedly.
 */
describe('B21 · prefers-reduced-motion', () => {
  const css = readFileSync(join(__dirname, '../ui/tokens.css'), 'utf8');

  it('kills all animations and transitions under reduced motion', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('animation-duration:.01ms !important');
    expect(css).toContain('transition-duration:.01ms !important');
  });
});
