import path from 'node:path';

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * Extract Markdown link targets from a page body. Both `[text](path.md)` and
 * `[[path]]` forms are understood; external URLs and anchors are skipped.
 */
export function extractLinks(body: string): Array<{ target: string; line: number }> {
  const out: Array<{ target: string; line: number }> = [];
  const lines = body.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const raw = match[1];
      if (raw) out.push({ target: raw, line: index + 1 });
    }
    for (const match of line.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
      const raw = match[1]?.trim();
      if (raw) out.push({ target: raw, line: index + 1 });
    }
  }
  return out.filter((link) => !EXTERNAL.test(link.target) && !link.target.startsWith('#'));
}

/** Resolve a link in pagePath to a space-relative path, or null if not internal. */
export function resolveLinkTarget(pagePath: string, href: string): string | null {
  if (EXTERNAL.test(href) || href.startsWith('#')) return null;
  let target = href.split('#')[0]?.split('?')[0] ?? '';
  if (target === '') return null;
  try {
    target = decodeURI(target);
  } catch {
    // keep the raw target
  }
  if (target.startsWith('/')) {
    target = target.replace(/^\/+/, '');
    if (!target.startsWith('wiki/') && !target.startsWith('raw/')) target = `wiki/${target}`;
  } else {
    target = path.posix.join(path.posix.dirname(pagePath), target);
  }
  target = path.posix.normalize(target);
  if (target.startsWith('..')) return null;
  if (!path.posix.extname(target) && !target.startsWith('raw/')) target = `${target}.md`;
  return target;
}
