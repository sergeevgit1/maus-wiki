import type { WikiConfig } from './config.js';
import { extractLinks, resolveLinkTarget } from './links.js';
import { allPages } from './search/query.js';

/** Pages that contain an internal link pointing at pagePath. */
export function backlinksFor(cfg: WikiConfig, space: string, pagePath: string): string[] {
  const result = new Set<string>();
  for (const page of allPages(cfg, space)) {
    if (page.path === pagePath) continue;
    for (const link of extractLinks(page.body)) {
      const target = resolveLinkTarget(page.path, link.target);
      if (target === pagePath) result.add(page.path);
    }
  }
  return [...result].sort();
}
