// Markdown to HTML for the drawer, with one rule above all: nothing from a job file reaches
// the page as markup. Every piece of text goes through `esc` before it is put in a tag, and the
// only tags this module writes are its own. Issue text is untrusted (anyone can file an issue).
//
// Not a full CommonMark: headings, fenced code, lists (with task boxes), quotes, tables,
// rules, paragraphs, and inline code, bold, italics and http(s) links. Anything else is text.

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** Inline spans. Code spans are cut out first so their contents are never styled. */
function inline(raw: string): string {
  return raw
    .split(/(`[^`\n]+`)/)
    .map((part, i) => {
      if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`;
      return esc(part)
        .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "<strong>$1</strong>")
        .replace(/(?<![*\w])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![*\w])/g, "<em>$1</em>")
        // The url is already escaped, so it cannot close the attribute. Only http(s) becomes a link.
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    })
    .join("");
}

const LIST_ITEM = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const isDivider = (l: string) => /^\s*\|[\s:|-]+\|\s*$/.test(l) && l.includes("-");

function startsBlock(l: string): boolean {
  return FENCE.test(l) || HEADING.test(l) || /^\s*>/.test(l) || LIST_ITEM.test(l) || isTableRow(l) || RULE.test(l);
}

function blocks(lines: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++; // the closing fence; a fence left open runs to the end
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // The drawer's own title is an h3, so the document's headings sit below it.
      const level = Math.min(heading[1]!.length + 2, 6);
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push("<hr>"); i++; continue; }

    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${blocks(body)}</blockquote>`);
      continue;
    }

    if (isTableRow(line)) {
      const rows: string[] = [];
      while (i < lines.length && isTableRow(lines[i]!)) rows.push(lines[i++]!);
      const cells = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      const hasHead = rows.length > 1 && isDivider(rows[1]!);
      const body = rows.filter((r) => !isDivider(r));
      out.push(
        "<table>" +
          body.map((r, n) => `<tr>${cells(r).map((c) => (hasHead && n === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join("")}</tr>`).join("") +
          "</table>",
      );
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]!);
        if (m) {
          const depth = Math.min(Math.floor(m[1]!.length / 2), 4);
          const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]!);
          const text = task ? inline(task[2]!) : inline(m[3]!);
          const cls = task ? ` class="task${task[1] === " " ? "" : " done"}"` : "";
          items.push(`<li${cls} data-depth="${depth}">${text}</li>`);
          i++;
        } else if (items.length && /^\s{2,}\S/.test(lines[i]!)) {
          // A wrapped line of the previous item.
          items[items.length - 1] = items[items.length - 1]!.replace(/<\/li>$/, ` ${inline(lines[i]!.trim())}</li>`);
          i++;
        } else break;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && (para.length === 0 || !startsBlock(lines[i]!))) para.push(lines[i++]!.trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("");
}

export interface RenderedDoc {
  /** The `## Summary` section, shown first; null when the file has none. */
  summaryHtml: string | null;
  /** Everything else. */
  bodyHtml: string;
}

/** Cut the `## Summary` section (up to the next heading of level 1 or 2) out of the lines. */
function splitSummary(lines: string[]): { rest: string[]; summary: string[] | null } {
  let inFence = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i]!)) inFence = !inFence;
    if (!inFence && /^##\s+Summary\s*$/i.test(lines[i]!)) { start = i; break; }
  }
  if (start === -1) return { rest: lines, summary: null };
  let end = start + 1;
  inFence = false;
  for (; end < lines.length; end++) {
    if (FENCE.test(lines[end]!)) inFence = !inFence;
    if (!inFence && /^#{1,2}\s/.test(lines[end]!)) break;
  }
  return { rest: [...lines.slice(0, start), ...lines.slice(end)], summary: lines.slice(start + 1, end) };
}

export function renderMarkdown(text: string): RenderedDoc {
  const { rest, summary } = splitSummary(text.replace(/\r\n?/g, "\n").split("\n"));
  return { summaryHtml: summary === null ? null : blocks(summary), bodyHtml: blocks(rest) };
}

/** A file that is not markdown is shown as text, escaped. */
export function renderPlain(text: string): RenderedDoc {
  return { summaryHtml: null, bodyHtml: `<pre><code>${esc(text)}</code></pre>` };
}
