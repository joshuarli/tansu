/** Lines `from..to` of one text that lines `otherFrom..otherTo` of the other replace. */
export type LineChange = { from: number; to: number; otherFrom: number; otherTo: number };

const MAX_CELLS = 4_000_000;

/** The runs of lines that differ, in order. Texts too large to align come back as one run. */
export function lineChanges(lines: readonly string[], others: readonly string[]): LineChange[] {
  let start = 0;
  while (start < lines.length && start < others.length && lines[start] === others[start]) start += 1;
  let end = lines.length;
  let otherEnd = others.length;
  while (end > start && otherEnd > start && lines[end - 1] === others[otherEnd - 1]) {
    end -= 1;
    otherEnd -= 1;
  }
  if (end === start && otherEnd === start) return [];
  const rows = end - start;
  const columns = otherEnd - start;
  if (rows === 0 || columns === 0 || rows * columns > MAX_CELLS) {
    return [{ from: start, to: end, otherFrom: start, otherTo: otherEnd }];
  }

  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  const shared = (row: number, column: number) => common[row * width + column] ?? 0;
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      common[row * width + column] = lines[start + row] === others[start + column]
        ? shared(row + 1, column + 1) + 1
        : Math.max(shared(row + 1, column), shared(row, column + 1));
    }
  }

  const changes: LineChange[] = [];
  let row = 0;
  let column = 0;
  let open: LineChange | null = null;
  while (row < rows || column < columns) {
    if (row < rows && column < columns && lines[start + row] === others[start + column]) {
      open = null;
      row += 1;
      column += 1;
      continue;
    }
    if (open === null) {
      open = { from: start + row, to: start + row, otherFrom: start + column, otherTo: start + column };
      changes.push(open);
    }
    if (column === columns || row < rows && shared(row + 1, column) >= shared(row, column + 1)) {
      row += 1;
      open.to += 1;
    } else {
      column += 1;
      open.otherTo += 1;
    }
  }
  return changes;
}
