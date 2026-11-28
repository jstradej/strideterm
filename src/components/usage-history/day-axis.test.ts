import { describe, expect, it } from "vitest";
import { DAY_COLUMN_GAP, dayAxisTicks } from "./day-axis.js";

const days = (n: number) => Array.from({ length: n }, (_, i) => `Nov ${String(i + 1).padStart(2, "0")}`);
const labelled = (ticks: ReturnType<typeof dayAxisTicks>) =>
  ticks.flatMap((tick, i) => (tick.label === null ? [] : [i]));

/** Lays the labels out the way the CSS does: centred in their column, or pinned to its edge when wider. */
function layout(n: number, width: number): Array<{ left: number; right: number }> {
  const textWidth = 6 * 6.2;
  const pitch = (width + DAY_COLUMN_GAP) / n;
  return dayAxisTicks(days(n), width).flatMap((tick, i) => {
    if (tick.label === null) return [];
    const cellLeft = i * pitch;
    const cellRight = cellLeft + pitch - DAY_COLUMN_GAP;
    const overflows = textWidth > cellRight - cellLeft;
    if (tick.pin === "start" && overflows) return [{ left: cellLeft, right: cellLeft + textWidth }];
    if (tick.pin === "end" && overflows) return [{ left: cellRight - textWidth, right: cellRight }];
    const centre = (cellLeft + cellRight) / 2;
    return [{ left: centre - textWidth / 2, right: centre + textWidth / 2 }];
  });
}

describe("dayAxisTicks", () => {
  it("labels every day when the columns are wide enough", () => {
    expect(labelled(dayAxisTicks(days(8), 1300))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("thins labels on a narrow chart and always keeps the newest day", () => {
    const ticks = labelled(dayAxisTicks(days(90), 1300));
    expect(ticks.at(-1)).toBe(89);
    expect(ticks.length).toBeLessThan(30);
    const step = ticks[1]! - ticks[0]!;
    expect(ticks.every((index, i) => i === 0 || index - ticks[i - 1]! === step)).toBe(true);
  });

  it("re-labels every day once the chart grows wide enough", () => {
    expect(labelled(dayAxisTicks(days(8), 300)).length).toBeLessThan(8);
    expect(labelled(dayAxisTicks(days(8), 900)).length).toBe(8);
  });

  it("pins labels that would spill past a chart edge", () => {
    const ticks = dayAxisTicks(days(86), 1300);
    expect(ticks[0]?.label).not.toBeNull();
    expect(ticks[0]?.pin).toBe("start");
    expect(ticks.at(-1)?.pin).toBe("end");
    expect(dayAxisTicks(days(2), 1300).map((tick) => tick.pin)).toEqual([null, null]);
  });

  it("never overlaps labels or spills past the chart, pinned or not", () => {
    for (const n of [1, 2, 3, 7, 8, 30, 31, 86, 89, 90, 91, 180, 365]) {
      for (let width = 200; width <= 1800; width += 20) {
        const boxes = layout(n, width);
        boxes.forEach((box, i) => {
          expect(box.left, `n=${n} width=${width}`).toBeGreaterThanOrEqual(-0.5);
          expect(box.right, `n=${n} width=${width}`).toBeLessThanOrEqual(width + 0.5);
          if (i > 0) expect(box.left - boxes[i - 1]!.right, `n=${n} width=${width}`).toBeGreaterThan(8);
        });
      }
    }
  });

  it("falls back to a few labels before the width is known", () => {
    expect(labelled(dayAxisTicks(days(8), 0))).toEqual([3, 7]);
    expect(labelled(dayAxisTicks(days(1), 0))).toEqual([0]);
    expect(dayAxisTicks([], 500)).toEqual([]);
  });
});
