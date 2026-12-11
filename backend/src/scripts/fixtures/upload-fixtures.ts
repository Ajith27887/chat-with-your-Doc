// Small in-memory files for test-upload.ts.
import { crc32 } from "node:zlib";

export function pdfBytes(text: string) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${text}\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
    "latin1",
  );
}

// The 8-byte PNG signature plus a little more: a real image, not a PDF.
export const pngBytes = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000050001" +
    "0d0a2db40000000049454e44ae426082",
  "hex",
);

// A minimal stored (uncompressed) zip.
function zip(entries: Record<string, string>) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(content, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function docxBytes(text: string) {
  return docxWithBody(`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`);
}

const wp = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const wcell = (text: string) => `<w:tc>${wp(text)}</w:tc>`;

// A DOCX with a heading paragraph, text, and a 3×3 table.
export function docxWithTable() {
  const row = (cells: string[]) => `<w:tr>${cells.map(wcell).join("")}</w:tr>`;
  return docxWithBody(
    wp("Service agreement") +
      wp("The parties agree to the payment terms below.") +
      `<w:tbl>${row(["Clause", "Term", "Days"])}${row(["14.2(b)", "Invoice payment", "30"])}${row(["14.3", "Late fee notice", "10"])}</w:tbl>` +
      wp("Signed by both parties."),
  );
}

function docxWithBody(body: string) {
  return zip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "word/document.xml":
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${body}</w:body></w:document>`,
  });
}

// A zip that isn't a Word document.
export const plainZipBytes = zip({ "notes.txt": "hello" });

// A real multi-page PDF with a text layer (Helvetica), one string[] of lines
// per page. Lines starting with "|" are laid out as table rows: their cells
// are drawn in columns, so a reader sees a table and the text layer has the
// cell values. Characters outside latin1 are not supported.
export function multiPagePdf(pages: string[][]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add(""); // filled in below
  const pagesObj = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pageIds: number[] = [];
  for (const lines of pages) {
    const ops: string[] = [];
    let y = 760;
    for (const line of lines) {
      if (line.startsWith("|")) {
        const cells = line.split("|").slice(1, -1).map((c) => c.trim());
        cells.forEach((cell, i) => ops.push(`BT /F1 11 Tf ${72 + i * 150} ${y} Td (${esc(cell)}) Tj ET`));
      } else if (line.startsWith("# ")) {
        ops.push(`BT /F1 16 Tf 72 ${y} Td (${esc(line.slice(2))}) Tj ET`);
      } else if (line) {
        ops.push(`BT /F1 11 Tf 72 ${y} Td (${esc(line)}) Tj ET`);
      }
      y -= line.startsWith("# ") ? 26 : 16;
    }
    const stream = ops.join("\n");
    const content = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    pageIds.push(
      add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// The sample report used by test:process and ingest:live: three pages, a
// table on page 2.
export function sampleReportPdf() {
  return multiPagePdf([
    [
      "# Northwind Quarterly Report",
      "This report covers the third quarter for the Northwind regional offices.",
      "Revenue grew in every region, led by the northern office.",
      "Headcount stayed flat while support tickets fell by a fifth.",
    ],
    [
      "# Revenue by region",
      "The table below lists revenue in thousands of dollars.",
      "| Region | Q2 | Q3 |",
      "| North | 410 | 482 |",
      "| South | 300 | 315 |",
      "| West | 275 | 290 |",
      "Clause 14.2(b) applies to all regional figures.",
    ],
    [
      "# Outlook",
      "The fourth quarter is expected to follow the same trend.",
      "Hiring will resume in the western office in January.",
    ],
  ]);
}
