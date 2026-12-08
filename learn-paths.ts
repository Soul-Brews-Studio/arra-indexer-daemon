// learn-paths.ts: which files count as learn Markdown. Pure copies of the helpers in core's src/indexer/learn-doc-source.ts
// (the rest of that file parses and stores documents, and stays in core). tests/parity-paths.test.ts compares them with core's.
import path from 'node:path';

export const PSI_LEARN_REL = path.join('ψ', 'learn');
export const MEMORY_LEARN_REL = path.join('ψ', 'memory', 'learnings');
const PROJECT_PSI_RE = /^(?:github\.com|gitlab\.com|bitbucket\.org)\/[^/]+\/[^/]+\/(ψ\/.*)$/;

export function normalizeSourceFile(repoRoot: string, filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join('/');
}

export function isMarkdownFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

function localPsiPath(sourceFile: string): string {
  const normalized = sourceFile.split(path.sep).join('/');
  return normalized.match(PROJECT_PSI_RE)?.[1] ?? normalized;
}

export function isPsiLearnSource(sourceFile: string): boolean {
  const local = localPsiPath(sourceFile);
  return local.startsWith('ψ/learn/') && !local.startsWith('ψ/learn/security-corpus/');
}

export function isMemoryLearningSource(sourceFile: string): boolean {
  return localPsiPath(sourceFile).startsWith('ψ/memory/learnings/');
}

/** Project-first vault dirs: {host}/{org}/{repo}/ψ for github.com, gitlab.com, bitbucket.org. Copy of core's discoverProjectPsiDirs (src/indexer/discovery.ts). */
export function discoverProjectPsiDirs(repoRoot: string, fs: typeof import('node:fs')): string[] {
  const dirs: string[] = [];
  for (const host of ['github.com', 'gitlab.com', 'bitbucket.org']) {
    const hostDir = path.join(repoRoot, host);
    if (!fs.existsSync(hostDir)) continue;
    for (const org of fs.readdirSync(hostDir)) {
      const orgDir = path.join(hostDir, org);
      if (!fs.statSync(orgDir).isDirectory()) continue;
      for (const repo of fs.readdirSync(orgDir)) {
        const psiDir = path.join(orgDir, repo, 'ψ');
        if (fs.existsSync(psiDir) && fs.statSync(psiDir).isDirectory()) dirs.push(psiDir);
      }
    }
  }
  return dirs;
}
