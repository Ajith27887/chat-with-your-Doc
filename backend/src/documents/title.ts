// A document title from the uploaded file's name. Used only as display text,
// never in a file path.
export function titleFromFileName(originalName: string | undefined): string {
  if (!originalName) return "Untitled";
  // busboy reads multipart header values as latin1; browsers send UTF-8.
  const utf8 = Buffer.from(originalName, "latin1").toString("utf8");
  const name = utf8.includes("�") ? originalName : utf8;
  const base = name.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return clean || "Untitled";
}
