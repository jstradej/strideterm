const MAX_LENGTH = 40;

/**
 * A branch name from the task text: diacritics stripped, lower case, [a-z0-9] words joined by "-", cut at a word
 * boundary. A name already taken gets -2, -3…, because createWorktree attaches nothing and would refuse it. Branch
 * names are compared as their folder names, which fold "/" into "-". Empty when the text has no usable characters.
 */
export function branchNameFromPrompt(prompt: string, taken: readonly string[] = []): string {
  const words =
    prompt
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z0-9]+/g) || [];
  let base = "";
  for (const word of words) {
    const next = base ? `${base}-${word}` : word.slice(0, MAX_LENGTH);
    if (next.length > MAX_LENGTH) break;
    base = next;
  }
  if (!base) return "";
  const used = new Set(["head", ...taken.map((name) => name.toLowerCase().replace(/\//g, "-"))]);
  let name = base;
  for (let suffix = 2; used.has(name); suffix += 1) name = `${base}-${suffix}`;
  return name;
}
