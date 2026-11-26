// Pure reading-order text assembler (4.5), split from the pdfjs shell in
// renderer.ts so the geometry — line grouping, word spacing, paragraph breaks —
// is unit-testable without a real PDF. pdfjs hands back positioned text runs in
// roughly content order; this re-derives human reading order from their
// coordinates rather than trusting that order.

/** One positioned text run from pdfjs (one `getTextContent` item). Coordinates
 *  are the run's baseline in PDF points, origin BOTTOM-left — so a larger `y` is
 *  higher up the page (earlier in reading order). */
export interface TextPiece {
  str: string;
  x: number;
  y: number;
  /** advance width in points (used to detect inter-run gaps → spaces). */
  width: number;
  /** text height ≈ font size in points (used to scale the tolerances). */
  height: number;
}

/**
 * A pdf.js `getTextContent` item as a {@link TextPiece} positioned on the page AS
 * DISPLAYED: `viewport` is the page's viewport at scale 1 with its rotation
 * applied (y-down), flipped back to the y-up baseline assembleText expects.
 * Feeding raw user-space coordinates scrambled any page with a /Rotate.
 */
export function displayPiece(
  item: { str: string; transform?: number[]; width?: number; height?: number },
  viewport: { transform: number[]; height: number }
): TextPiece {
  const t = item.transform ?? [1, 0, 0, 1, 0, 0];
  const v = viewport.transform;
  const x = v[0] * t[4] + v[2] * t[5] + v[4];
  const y = v[1] * t[4] + v[3] * t[5] + v[5];
  return {
    str: item.str,
    x,
    y: viewport.height - y,
    width: item.width ?? 0,
    height: item.height || Math.hypot(t[2], t[3]) || 12
  };
}

/**
 * Assemble positioned text runs into reading-order plain text.
 *
 * Tolerances scale to the page's median text height so the same logic handles a
 * 6pt footnote and a 48pt heading: runs within half a line of each other share a
 * line; a vertical gap wider than ~1.4 lines starts a new paragraph (blank
 * line); within a line, a horizontal gap wider than ~a quarter-em inserts a
 * space (pdfjs splits a line into runs that often lack the joining space).
 */
export function assembleText(pieces: TextPiece[]): string {
  const runs = pieces.filter((p) => p.str.length > 0);
  if (runs.length === 0) return '';

  const heights = runs
    .map((p) => p.height)
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  const medianH = heights.length ? heights[Math.floor(heights.length / 2)] : 12;
  const lineTol = medianH * 0.5;
  const paraGap = medianH * 1.4;
  const spaceThresh = medianH * 0.25;

  // Top-to-bottom: stable sort by descending y. Same-line runs (y within lineTol)
  // end up adjacent, so a single forward pass can group them.
  const sorted = [...runs].sort((a, b) => b.y - a.y);

  const lines: { y: number; runs: TextPiece[] }[] = [];
  for (const run of sorted) {
    const line = lines[lines.length - 1];
    if (line && line.y - run.y <= lineTol) {
      line.runs.push(run);
    } else {
      lines.push({ y: run.y, runs: [run] });
    }
  }

  const out: string[] = [];
  let prevY: number | null = null;
  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x);

    let text = '';
    let prevEnd: number | null = null;
    for (const run of line.runs) {
      if (
        prevEnd !== null &&
        run.x - prevEnd > spaceThresh &&
        !text.endsWith(' ') &&
        !run.str.startsWith(' ')
      ) {
        text += ' ';
      }
      text += run.str;
      prevEnd = run.x + run.width;
    }
    text = text.replace(/[ \t]{2,}/g, ' ').trimEnd();

    // A vertical gap wider than a paragraph's worth → blank line separator.
    if (prevY !== null && prevY - line.y > paraGap) out.push('');
    out.push(text);
    prevY = line.y;
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A text extract of the workspace, page by page in grid order. Page numbers are
 *  1-based grid positions, the numbers the thumbnails show. */
export interface TextExtract {
  /** The .txt contents: every page under a `--- Page N ---` line, a page with
   *  nothing to give included, so the file accounts for every page. */
  text: string;
  /** Pages that read fine and have no selectable text (scans, photos, blanks). */
  empty: number[];
  /** Pages whose text could not be read at all. */
  failed: number[];
  pageCount: number;
}

/**
 * Lay out a per-page extract (`null` = the page could not be read, `''` = it has
 * no text layer). Every page keeps its marker: when only some pages had text, the
 * rest used to vanish from the file without a trace (an 81-page mixed group came
 * out as 41 pages of text with nothing to say which were missing).
 */
export function formatExtract(pages: (string | null)[]): TextExtract {
  const empty: number[] = [];
  const failed: number[] = [];
  const blocks = pages.map((text, i) => {
    const n = i + 1;
    let body = text?.trim() ?? '';
    if (text === null) {
      failed.push(n);
      body = '[the text on this page could not be read]';
    } else if (body === '') {
      empty.push(n);
      body = '[no selectable text on this page]';
    }
    return `--- Page ${n} ---\n${body}`;
  });
  return { text: blocks.join('\n\n'), empty, failed, pageCount: pages.length };
}

/** "2, 4, 6–9, 12" — runs collapse to ranges; past `max` items the rest is a count. */
export function pageList(pages: number[], max = 10): string {
  const items: string[] = [];
  let covered = 0;
  for (let i = 0; i < pages.length && items.length < max; ) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    items.push(j > i ? `${pages[i]}–${pages[j]}` : `${pages[i]}`);
    covered += j - i + 1;
    i = j + 1;
  }
  const rest = pages.length - covered;
  return rest > 0 ? `${items.join(', ')} and ${rest} more` : items.join(', ');
}

/** True when no page gave any text: there is nothing worth saving. */
export function extractIsEmpty(r: TextExtract): boolean {
  return r.empty.length + r.failed.length === r.pageCount;
}

/** What to tell the user after an extract, or null when every page gave text. */
export function extractNotice(r: TextExtract): string | null {
  const { empty, failed, pageCount } = r;
  const which = (pages: number[]) =>
    pages.length < pageCount
      ? `${pages.length} of the ${pageCount} pages (${pageList(pages)})`
      : pageCount === 1 ? 'the page' : pageCount === 2 ? 'both pages' : `all ${pageCount} pages`;
  const lines: string[] = [];
  if (extractIsEmpty(r)) lines.push('No text could be extracted, so no .txt was saved.');
  if (empty.length > 0) {
    lines.push(`No selectable text on ${which(empty)}. Text extraction needs a real text layer, which scans and photos don’t have (OCR isn’t included).`);
  }
  if (failed.length > 0) lines.push(`The text on ${which(failed)} could not be read.`);
  if (lines.length > 0 && !extractIsEmpty(r)) lines.push('The .txt marks each of these pages.');
  return lines.length > 0 ? lines.join('\n\n') : null;
}
