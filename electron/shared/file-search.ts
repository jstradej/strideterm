export interface FileMatch {
  path: string;
  hits: number[];
}
interface Candidate extends FileMatch {
  score: number;
}

function boundary(path: string, i: number) {
  return i === 0 || "/-_ .".includes(path[i - 1]) || (/[A-Z]/.test(path[i]) && /[a-z]/.test(path[i - 1]));
}

// Prefer contiguous basename hits, then initials at path, word and camelCase boundaries.
// Tighten a subsequence backwards so a stray early letter doesn't spread the highlight.
function matchTerm(path: string, lower: string, base: number, term: string, hits: number[]) {
  let start = lower.indexOf(term, base);
  // A complete directory component beats an accidental substring inside a file name.
  if (start !== base && base > 0) {
    const folder = lower.indexOf("/" + term + "/");
    if (lower.startsWith(term + "/")) start = 0;
    else if (folder >= 0) start = folder + 1;
  }
  if (start < 0) start = lower.indexOf(term);
  if (start >= 0) {
    for (let i = 0; i < term.length; i++) hits.push(start + i);
    if (lower === term) return 1600;
    if (start < base && boundary(path, start) && path[start + term.length] === "/") return 970;
    if (start === base && start + term.length === path.length) return 1400;
    if (start === base && path[start + term.length] === ".") return 1250;
    return (start >= base ? 800 : 450) + (start === base ? 220 : boundary(path, start) ? 110 : 0);
  }
  let end = -1;
  for (const offset of [base, 0]) {
    end = offset - 1;
    for (let i = 0; i < term.length; i++) {
      end = lower.indexOf(term[i], end + 1);
      if (end < 0) break;
    }
    if (end >= 0 || !base) break;
  }
  if (end < 0) return -1;
  let next = end + 1;
  let score = 0;
  for (let i = term.length - 1; i >= 0; i--) {
    const pos = lower.lastIndexOf(term[i], next - 1);
    hits.push(pos);
    if (boundary(path, pos)) score += 12;
    if (pos + 1 === next) score += 4;
    next = pos;
  }
  return (
    (next >= base ? 380 : 140) +
    (next === base ? 70 : 0) +
    Math.round((220 * score) / (16 * term.length)) -
    Math.min(120, end - next)
  );
}

export const FILE_SEARCH_PAGE_SIZE = 60;

export interface FileSearchResult {
  expired?: boolean;
  matches: FileMatch[];
  count: number;
  scanned: number;
  done: boolean;
  partial: boolean;
}
export function createFileRanker(query: string, recent: string[]) {
  const literal = query.toLowerCase().trim();
  const terms = literal.split(/\s+/).filter(Boolean);
  const recency = new Map(recent.map((p, i) => [p, Math.max(1, 30 - i)]));
  const top: Candidate[] = [];
  let count = 0;
  function add(path: string) {
    const lower = path.toLowerCase(),
      base = path.lastIndexOf("/") + 1;
    const hits: number[] = [];
    let score = (recency.get(path) ?? 0) * (terms.length ? 1 : 1000) - Math.min(path.length, 100);
    for (const term of terms) {
      const points = matchTerm(path, lower, base, term, hits);
      if (points < 0) return;
      score += points;
    }
    // A pasted path with spaces must outrank files matching individual words.
    if (terms.length > 1 && lower === literal) score = Number.MAX_SAFE_INTEGER;
    count++;
    // Keep only the best rows, with stable ties independent of the directory enumeration order.
    let lo = 0,
      hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = top[mid];
      if (score > other.score || (score === other.score && path < other.path)) hi = mid;
      else lo = mid + 1;
    }
    if (lo < FILE_SEARCH_PAGE_SIZE) {
      top.splice(lo, 0, { path, score, hits });
      if (top.length > FILE_SEARCH_PAGE_SIZE) top.pop();
    }
  }
  return { add, result: () => ({ count, matches: top.slice() }) };
}
