import type { WikiConfig } from './config.js';
import type { LintReport } from './types.js';
import { extractLinks, resolveLinkTarget } from './links.js';
import { allPages } from './search/query.js';
import { getDb } from './search/db.js';

export function lintSpace(cfg: WikiConfig, space: string): LintReport {
  const rows = allPages(cfg, space);
  const pageSet = new Set(rows.map((row) => row.path));
  const rawSet = new Set(
    (
      getDb(cfg)
        .prepare('SELECT path FROM sources WHERE space = ?')
        .all(space) as Array<{ path: string }>
    ).map((row) => row.path),
  );

  const backlinks = new Map<string, Set<string>>();
  for (const page of rows) backlinks.set(page.path, new Set());

  const brokenLinks: LintReport['brokenLinks'] = [];
  for (const page of rows) {
    const body = page.body;
    for (const link of extractLinks(body)) {
      const target = resolveLinkTarget(page.path, link.target);
      if (!target) continue;
      if (pageSet.has(target)) {
        if (target !== page.path) backlinks.get(target)?.add(page.path);
      } else if (!rawSet.has(target)) {
        brokenLinks.push({ page: page.path, target, line: link.line });
      }
    }
  }

  const orphans = rows
    .filter((page) => (backlinks.get(page.path)?.size ?? 0) === 0)
    .map((page) => page.path)
    .sort();

  const emptyPages = rows
    .filter((page) => page.body.trim().length < 20)
    .map((page) => page.path)
    .sort();

  const byTitle = new Map<string, string[]>();
  for (const page of rows) {
    const key = page.title.trim().toLowerCase().replace(/\s+/g, ' ');
    const list = byTitle.get(key) ?? [];
    list.push(page.path);
    byTitle.set(key, list);
  }
  const duplicateTitles = [...byTitle.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([title, pages]) => ({ title, pages: pages.sort() }))
    .sort((a, b) => a.title.localeCompare(b.title));

  const pagesWithoutSource = rows
    .filter((page) => {
      try {
        const sources = JSON.parse(page.sources) as unknown;
        return !Array.isArray(sources) || sources.length === 0;
      } catch {
        return true;
      }
    })
    .map((page) => page.path)
    .sort();

  const cutoff = Date.now() - cfg.staleDays * 24 * 60 * 60 * 1000;
  const stalePages = rows
    .filter((page) => {
      const time = Date.parse(page.updated);
      return !Number.isNaN(time) && time < cutoff;
    })
    .map((page) => ({ page: page.path, updated: page.updated }))
    .sort((a, b) => a.page.localeCompare(b.page));

  const contradictionCandidates = duplicateTitles.map((entry) => ({
    title: entry.title,
    pages: entry.pages,
  }));

  return {
    space,
    generatedAt: new Date().toISOString(),
    summary: {
      pages: rows.length,
      brokenLinks: brokenLinks.length,
      orphans: orphans.length,
      emptyPages: emptyPages.length,
      duplicateTitles: duplicateTitles.length,
      pagesWithoutSource: pagesWithoutSource.length,
      stalePages: stalePages.length,
      contradictionCandidates: contradictionCandidates.length,
    },
    brokenLinks,
    orphans,
    emptyPages,
    duplicateTitles,
    pagesWithoutSource,
    stalePages,
    contradictionCandidates,
  };
}

export function lintToMarkdown(report: LintReport): string {
  const lines = [
    `# Lint — ${report.space}`,
    '',
    `Generated: ${report.generatedAt}`,
    '',
    `Pages: ${report.summary.pages} · broken links: ${report.summary.brokenLinks} · orphans: ${report.summary.orphans} · empty: ${report.summary.emptyPages} · duplicate titles: ${report.summary.duplicateTitles} · without source: ${report.summary.pagesWithoutSource} · stale: ${report.summary.stalePages}`,
    '',
  ];
  if (report.brokenLinks.length > 0) {
    lines.push('## Broken links', '');
    for (const link of report.brokenLinks) {
      lines.push(`- ${link.page}:${link.line} → ${link.target}`);
    }
    lines.push('');
  }
  if (report.orphans.length > 0) {
    lines.push('## Orphans', '');
    for (const page of report.orphans) lines.push(`- ${page}`);
    lines.push('');
  }
  if (report.duplicateTitles.length > 0) {
    lines.push('## Duplicate titles', '');
    for (const entry of report.duplicateTitles) {
      lines.push(`- ${entry.title}: ${entry.pages.join(', ')}`);
    }
    lines.push('');
  }
  if (report.pagesWithoutSource.length > 0) {
    lines.push('## Pages without a source', '');
    for (const page of report.pagesWithoutSource) lines.push(`- ${page}`);
    lines.push('');
  }
  if (report.stalePages.length > 0) {
    lines.push('## Stale pages', '');
    for (const page of report.stalePages) {
      lines.push(`- ${page.page} (updated ${entryDate(page.updated)})`);
    }
    lines.push('');
  }
  if (report.emptyPages.length > 0) {
    lines.push('## Empty pages', '');
    for (const page of report.emptyPages) lines.push(`- ${page}`);
    lines.push('');
  }
  return lines.join('\n');
}

function entryDate(value: string): string {
  return value.slice(0, 10);
}
