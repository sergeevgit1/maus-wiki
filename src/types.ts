export type PageStatus = 'draft' | 'active' | 'stale';

export const PAGE_STATUSES: readonly PageStatus[] = ['draft', 'active', 'stale'];

export interface PageMeta {
  title: string;
  description: string;
  tags: string[];
  space: string;
  created: string;
  updated: string;
  sources: string[];
  status: PageStatus;
  owner: string;
}

export interface Page {
  /** Space-relative path, always starting with `wiki/`. */
  path: string;
  meta: PageMeta;
  body: string;
  sha: string;
  size: number;
}

export interface SpaceInfo {
  name: string;
  pages: number;
  rawFiles: number;
  bytes: number;
  updated: string | null;
}

export interface RevisionRecord {
  id: string;
  space: string;
  path: string;
  sha: string;
  summary: string;
  author: string;
  operation: string;
  created: string;
  size: number;
  content: string;
}

export interface SearchHit {
  kind: 'page' | 'raw';
  path: string;
  title: string;
  snippet: string;
  score: number;
  updated: string | null;
}

export interface SourceRecord {
  path: string;
  sha256: string;
  size: number;
  registeredAt: string | null;
  parsedAt: string | null;
}

export interface LintReport {
  space: string;
  generatedAt: string;
  summary: {
    pages: number;
    brokenLinks: number;
    orphans: number;
    emptyPages: number;
    duplicateTitles: number;
    pagesWithoutSource: number;
    stalePages: number;
    contradictionCandidates: number;
  };
  brokenLinks: Array<{ page: string; target: string; line: number }>;
  orphans: string[];
  emptyPages: string[];
  duplicateTitles: Array<{ title: string; pages: string[] }>;
  pagesWithoutSource: string[];
  stalePages: Array<{ page: string; updated: string }>;
  contradictionCandidates: Array<{ title: string; pages: string[] }>;
}
