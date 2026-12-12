export interface LoupeImageOccurrence {
  alt: string;
  destination: string;
  start: number;
  end: number;
  linkedImage?: {
    destination: string;
    start: number;
    end: number;
  };
}

interface CodeRange {
  start: number;
  end: number;
}

function computeCodeRanges(markdown: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < markdown.length; i++) {
    if (markdown[i] === "\n") {
      lineStarts.push(i + 1);
    }
  }
  let openFence: { char: string; length: number; start: number } | null = null;
  for (let lineIndex = 0; lineIndex < lineStarts.length; lineIndex++) {
    const lineStart = lineStarts[lineIndex];
    if (lineStart === undefined) {
      continue;
    }
    const nextLineStart = lineStarts[lineIndex + 1],
      lineEnd = nextLineStart === undefined ? markdown.length : nextLineStart - 1;
    const line = markdown.slice(lineStart, lineEnd);
    const fenceMatch = /^( {0,3})(`{3,}|~{3,})/.exec(line);
    if (fenceMatch === null) {
      continue;
    }
    const fenceRun = fenceMatch[2];
    if (fenceRun === undefined) {
      continue;
    }
    const fenceChar = fenceRun[0];
    if (fenceChar === undefined) {
      continue;
    }
    const rest = line.slice(fenceMatch[0].length);
    if (openFence === null) {
      if (fenceChar === "`" && rest.includes("`")) {
        continue;
      }
      openFence = { char: fenceChar, length: fenceRun.length, start: lineStart };
    } else if (
      fenceChar === openFence.char &&
      fenceRun.length >= openFence.length &&
      /^[ \t]*$/.test(rest)
    ) {
      ranges.push({ start: openFence.start, end: lineEnd });
      openFence = null;
    }
  }
  if (openFence !== null) {
    ranges.push({ start: openFence.start, end: markdown.length });
  }

  let cursor = 0;
  const segments: CodeRange[] = [];
  for (const range of ranges) {
    if (cursor < range.start) {
      segments.push({ start: cursor, end: range.start });
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < markdown.length) {
    segments.push({ start: cursor, end: markdown.length });
  }
  for (const segment of segments) {
    let i = segment.start;
    while (i < segment.end) {
      if (markdown[i] !== "`") {
        i++;
        continue;
      }
      let runLength = 0;
      while (markdown[i + runLength] === "`") {
        runLength++;
      }
      let j = i + runLength;
      let closed = false;
      while (j < segment.end) {
        if (markdown[j] !== "`") {
          j++;
          continue;
        }
        let closeLength = 0;
        while (markdown[j + closeLength] === "`") {
          closeLength++;
        }
        if (closeLength === runLength) {
          ranges.push({ start: i, end: j + closeLength });
          i = j + closeLength;
          closed = true;
          break;
        }
        j += closeLength;
      }
      if (!closed) {
        i += runLength;
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function isMarkdownSpace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n";
}

interface LinkTables {
  bracketClose: Int32Array;
  titleParenClose: Int32Array;
  destinationStop: Int32Array;
}

type LinkTablesLoader = () => LinkTables;

function isDestinationBreak(char: string): boolean {
  return isMarkdownSpace(char) || char.charCodeAt(0) < 0x20;
}

function buildLinkTables(markdown: string): LinkTables {
  const length = markdown.length;
  const bracketClose = new Int32Array(length + 1).fill(-1);
  const titleParenClose = new Int32Array(length + 1).fill(-1);
  const destinationParenClose = new Int32Array(length + 1).fill(-1);
  const starts: number[] = [];
  const brackets: number[] = [];
  const titleParens: number[] = [];
  const destinationParens: number[] = [];
  let i = 0;
  while (i < length) {
    starts.push(i);
    const char = markdown.charAt(i);
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "[") {
      brackets.push(i);
    } else if (char === "]") {
      const open = brackets.pop();
      if (open !== undefined) {
        bracketClose[open] = i;
      }
    } else if (char === "(") {
      titleParens.push(i);
      destinationParens.push(i);
    } else if (char === ")") {
      const titleOpen = titleParens.pop();
      if (titleOpen !== undefined) {
        titleParenClose[titleOpen] = i;
      }
      const destinationOpen = destinationParens.pop();
      if (destinationOpen !== undefined) {
        destinationParenClose[destinationOpen] = i;
      }
    } else if (isDestinationBreak(char)) {
      destinationParens.length = 0;
    }
    i++;
  }

  const destinationStop = new Int32Array(length + 1);
  const stopAt = (position: number): number =>
    position >= length ? position : (destinationStop[position] ?? position);
  let segmentEnd = i;
  for (let index = starts.length - 1; index >= 0; index--) {
    const position = starts[index];
    if (position === undefined) {
      continue;
    }
    const char = markdown.charAt(position);
    if (char === "\\") {
      destinationStop[position] = stopAt(position + 2);
    } else if (char === ")") {
      destinationStop[position] = position;
    } else if (char === "(") {
      const close = destinationParenClose[position] ?? -1;
      destinationStop[position] = close < 0 ? segmentEnd : stopAt(close + 1);
    } else if (isDestinationBreak(char)) {
      destinationStop[position] = position;
      segmentEnd = position;
    } else {
      destinationStop[position] = stopAt(position + 1);
    }
  }
  return { bracketClose, titleParenClose, destinationStop };
}

function lazyLinkTables(markdown: string): LinkTablesLoader {
  let tables: LinkTables | undefined;
  return () => (tables ??= buildLinkTables(markdown));
}

function parseLinkTitle(markdown: string, pos: number, tables: LinkTablesLoader): number | null {
  const opener = markdown[pos];
  if (opener === '"' || opener === "'") {
    let i = pos + 1;
    while (i < markdown.length) {
      const char = markdown[i];
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === opener) {
        return i + 1;
      }
      i++;
    }
    return null;
  }
  if (opener === "(") {
    const close = tables().titleParenClose[pos] ?? -1;
    return close < 0 ? null : close + 1;
  }
  return null;
}

function parseLinkDestination(
  markdown: string,
  pos: number,
  tables: LinkTablesLoader,
): { destination: string; end: number } | null {
  let i = pos;
  while (isMarkdownSpace(markdown[i])) {
    i++;
  }
  let destination: string;
  if (markdown[i] === "<") {
    i++;
    const start = i;
    while (i < markdown.length && markdown[i] !== ">") {
      if (markdown[i] === "\\") {
        i += 2;
        continue;
      }
      if (markdown[i] === "\n" || markdown[i] === "<") {
        return null;
      }
      i++;
    }
    if (markdown[i] !== ">") {
      return null;
    }
    destination = markdown.slice(start, i);
    i++;
  } else {
    const start = i;
    i = start >= markdown.length ? start : (tables().destinationStop[start] ?? start);
    destination = markdown.slice(start, i);
  }
  let k = i;
  while (isMarkdownSpace(markdown[k])) {
    k++;
  }
  if (markdown[k] === ")") {
    return { destination, end: k + 1 };
  }
  if (k === i) {
    return null;
  }
  const titleEnd = parseLinkTitle(markdown, k, tables);
  if (titleEnd === null) {
    return null;
  }
  k = titleEnd;
  while (isMarkdownSpace(markdown[k])) {
    k++;
  }
  if (markdown[k] !== ")") {
    return null;
  }
  return { destination, end: k + 1 };
}

function parseImageAt(
  markdown: string,
  bangIndex: number,
  tables: LinkTablesLoader,
): LoupeImageOccurrence | null {
  const j = tables().bracketClose[bangIndex + 1] ?? -1;
  if (j < 0 || markdown[j + 1] !== "(") {
    return null;
  }
  const parsed = parseLinkDestination(markdown, j + 2, tables);
  if (parsed === null) {
    return null;
  }
  const linkedImage = parseEnclosingImageLink(markdown, bangIndex, parsed.end, tables);
  return {
    alt: markdown.slice(bangIndex + 2, j),
    destination: parsed.destination,
    start: bangIndex,
    end: parsed.end,
    ...(linkedImage === null ? {} : { linkedImage }),
  };
}

function parseEnclosingImageLink(
  markdown: string,
  imageStart: number,
  imageEnd: number,
  tables: LinkTablesLoader,
): NonNullable<LoupeImageOccurrence["linkedImage"]> | null {
  const linkStart = imageStart - 1;
  if (
    linkStart < 0 ||
    markdown[linkStart] !== "[" ||
    isMarkdownEscaped(markdown, linkStart) ||
    markdown[imageEnd] !== "]" ||
    markdown[imageEnd + 1] !== "("
  ) {
    return null;
  }
  const parsed = parseLinkDestination(markdown, imageEnd + 2, tables);
  return parsed === null
    ? null
    : { destination: parsed.destination, start: linkStart, end: parsed.end };
}

function isMarkdownEscaped(markdown: string, index: number): boolean {
  let backslashCount = 0;
  for (let i = index - 1; i >= 0 && markdown[i] === "\\"; i--) {
    backslashCount++;
  }
  return backslashCount % 2 === 1;
}

export function findLoupeImageOccurrences(markdown: string): LoupeImageOccurrence[] {
  const codeRanges = computeCodeRanges(markdown);
  const occurrences: LoupeImageOccurrence[] = [];
  const tables = lazyLinkTables(markdown);
  let i = 0;
  let codeIndex = 0;
  let code: CodeRange | null = codeRanges[0] ?? null;
  while (i < markdown.length) {
    while (code !== null && i >= code.end) {
      codeIndex++;
      code = codeRanges[codeIndex] ?? null;
    }
    if (code !== null && i >= code.start) {
      i = code.end;
      continue;
    }
    if (markdown[i] === "!" && markdown[i + 1] === "[" && !isMarkdownEscaped(markdown, i)) {
      const occurrence = parseImageAt(markdown, i, tables);
      if (occurrence !== null) {
        if (code !== null && occurrence.end > code.start) {
          i = code.end;
          continue;
        }
        occurrences.push(occurrence);
        i = occurrence.end;
        continue;
      }
    }
    i++;
  }
  return occurrences;
}

function unescapeMarkdownDestination(destination: string): string {
  return destination.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

export function resolveLoupeImageUrl(destination: string, sourceUrl: string): string | null {
  const trimmed = unescapeMarkdownDestination(destination).trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, sourceUrl);
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    return null;
  }
  return resolved.href;
}
