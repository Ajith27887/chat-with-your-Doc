// A small HTML → markdown converter for mammoth's DOCX output, which only
// uses a handful of tags: h1–h6, p, ul/ol/li, table/tr/th/td, strong, em, a,
// br and img. Tables become markdown pipe tables.

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

function decode(text: string) {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name in ENTITIES) return ENTITIES[name]!;
    if (name.startsWith("#x")) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(parseInt(name.slice(1), 10));
    return whole;
  });
}

// Inline markup inside a block: bold, italics, links; other tags dropped.
function inline(html: string, { inCell = false } = {}) {
  let s = html
    .replace(/<br\s*\/?>/gi, inCell ? " " : "\n")
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, "**$2**")
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, "*$2*")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) =>
      href.startsWith("#") ? text : `[${text}](${href})`,
    )
    .replace(/<img\b[^>]*>/gi, "[image]")
    .replace(/<\/p>\s*<p>/gi, inCell ? " " : "\n")
    .replace(/<[^>]+>/g, "");
  s = decode(s).replace(/[ \t]+/g, " ");
  if (inCell) s = s.replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return s.trim();
}

function table(html: string) {
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) =>
    [...r[1]!.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => inline(c[2]!, { inCell: true })),
  );
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
  const line = (r: string[]) => `| ${pad(r).join(" | ")} |`;
  const [head, ...body] = rows;
  return [line(head!), `| ${Array(width).fill("---").join(" | ")} |`, ...body.map(line)].join("\n");
}

export function htmlToMarkdown(html: string): string {
  const blocks: string[] = [];
  // Tables first, so their cells' <p> tags aren't read as paragraphs.
  const tables: string[] = [];
  const withoutTables = html.replace(/<table\b[\s\S]*?<\/table>/gi, (t) => {
    tables.push(table(t));
    return `<p>\u0000TABLE${tables.length - 1}\u0000</p>`;
  });
  const blockRe = /<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>|<(ol)\b[^>]*>|<\/(ol)>/gi;
  let ordered = 0;
  for (const m of withoutTables.matchAll(blockRe)) {
    if (m[3]) {
      ordered = 1;
      continue;
    }
    if (m[4]) {
      ordered = 0;
      continue;
    }
    const tag = m[1]!.toLowerCase();
    const body = m[2]!;
    const placeholder = /^\u0000TABLE(\d+)\u0000$/.exec(body);
    if (placeholder) {
      blocks.push(tables[Number(placeholder[1])]!);
      continue;
    }
    const text = inline(body.replace(/<(ul|ol)\b[\s\S]*$/i, ""));
    if (!text) continue;
    if (tag.startsWith("h")) blocks.push(`${"#".repeat(Number(tag[1]))} ${text}`);
    else if (tag === "li") blocks.push(ordered ? `${ordered++}. ${text}` : `- ${text}`);
    else blocks.push(text);
  }
  // Consecutive list items belong to one block.
  return blocks
    .join("\n\n")
    .replace(/^((?:- |\d+\. ).*)\n\n(?=- |\d+\. )/gm, "$1\n")
    .trim();
}
