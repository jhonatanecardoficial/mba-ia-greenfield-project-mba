import { generateVideoSlug } from './slug.util';

describe('generateVideoSlug', () => {
  it('generates an 11-character URL-safe slug', () => {
    const slug = generateVideoSlug();
    expect(slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('generates unique slugs across a large batch', () => {
    const sampleSize = 500;
    const slugs = new Set(
      Array.from({ length: sampleSize }, generateVideoSlug),
    );
    expect(slugs.size).toBe(sampleSize);
  });
});
