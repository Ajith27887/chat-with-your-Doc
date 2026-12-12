import { findQuote, isSeparatorRow, rowMatchesQuote, tableCells } from "@/lib/highlight";

// A cited chunk's text with the quote highlighted. Markdown tables render as
// <table>; everything else as plain text. All of it is React text nodes:
// documents are written by other people, so their text never becomes HTML.

type Block = { kind: "text"; text: string } | { kind: "table"; rows: string[][] };

function blocks(content: string): Block[] {
  const out: Block[] = [];
  for (const line of content.split("\n")) {
    const cells = tableCells(line);
    const last = out.at(-1);
    if (cells) {
      if (last?.kind === "table") last.rows.push(cells);
      else out.push({ kind: "table", rows: [cells] });
    } else if (last?.kind === "text") {
      last.text += `\n${line}`;
    } else {
      out.push({ kind: "text", text: line });
    }
  }
  return out;
}

function TextBlock({ text, quote }: { text: string; quote: string }) {
  const at = findQuote(text, quote);
  return (
    <p className="whitespace-pre-wrap break-words">
      {at ? (
        <>
          {text.slice(0, at[0])}
          <mark className="rounded bg-yellow-200 px-0.5 text-zinc-900 dark:bg-yellow-700 dark:text-zinc-50">
            {text.slice(at[0], at[1])}
          </mark>
          {text.slice(at[1])}
        </>
      ) : (
        text
      )}
    </p>
  );
}

function TableBlock({ rows, quote }: { rows: string[][]; quote: string }) {
  const sep = rows.findIndex(isSeparatorRow);
  const head = sep === 1 ? rows[0] : undefined;
  const body = rows.filter((r, i) => !isSeparatorRow(r) && !(head && i === 0));
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        {head && (
          <thead>
            <tr>
              {head.map((c, i) => (
                <th key={i} className="border border-zinc-300 bg-zinc-100 px-2 py-1 font-semibold dark:border-zinc-700 dark:bg-zinc-900">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {body.map((row, r) => {
            const hit = rowMatchesQuote(row, quote);
            return (
              <tr key={r} data-quoted={hit || undefined} className={hit ? "bg-yellow-200 text-zinc-900 dark:bg-yellow-700 dark:text-zinc-50" : ""}>
                {row.map((c, i) => (
                  <td key={i} className="border border-zinc-300 px-2 py-1 dark:border-zinc-700">
                    {c}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Whether the quote is shown anywhere in the rendered chunk.
export function quoteVisible(content: string, quote: string): boolean {
  return blocks(content).some((b) =>
    b.kind === "text" ? findQuote(b.text, quote) !== null : b.rows.some((r) => !isSeparatorRow(r) && rowMatchesQuote(r, quote)),
  );
}

export function ChunkText({ content, quote }: { content: string; quote: string }) {
  return (
    <div className="space-y-3 text-sm leading-relaxed">
      {blocks(content).map((b, i) =>
        b.kind === "text" ? <TextBlock key={i} text={b.text} quote={quote} /> : <TableBlock key={i} rows={b.rows} quote={quote} />,
      )}
    </div>
  );
}
