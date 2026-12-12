import type { TabTemplate } from "./types/state.js";

/** Apply an acknowledged-base → local title/command delta to the latest saved templates. */
export function rebaseTabTemplates(
  current: readonly TabTemplate[],
  base: readonly TabTemplate[],
  next: readonly TabTemplate[],
): TabTemplate[] {
  const baseById = new Map(base.map((template) => [template.id, template]));
  const nextById = new Map(next.map((template) => [template.id, template]));
  const merged = current.map((template) => ({ ...template }));
  const deletedIds = new Set(base.filter((template) => !nextById.has(template.id)).map((template) => template.id));
  for (let index = merged.length - 1; index >= 0; index--) {
    if (deletedIds.has(merged[index].id)) merged.splice(index, 1);
  }

  for (const localTemplate of next) {
    const baseTemplate = baseById.get(localTemplate.id);
    const currentIndex = merged.findIndex((template) => template.id === localTemplate.id);
    if (!baseTemplate) {
      // IDs are generated per row. If a collision nevertheless occurs, keep
      // the host's row instead of overwriting it with an unrelated addition.
      if (currentIndex < 0) merged.push({ ...localTemplate });
      continue;
    }

    if (currentIndex < 0) continue;
    const rebased = { ...merged[currentIndex] };
    if (localTemplate.title !== baseTemplate.title) rebased.title = localTemplate.title;
    if (localTemplate.command !== baseTemplate.command) rebased.command = localTemplate.command;
    merged[currentIndex] = rebased;
  }
  return merged;
}
