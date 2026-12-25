export interface CsvRecord {
  readonly line: number;
  readonly fields: string[];
}

export interface CsvSyntax {
  readonly line: number;
  readonly record: number;
  readonly field: number;
  readonly reason: "unterminated-quote" | "stray-quote" | "text-after-quote";
}

export function parseCsv(text: string, delimiter: "," | ";" | "\t" = ","): { records: CsvRecord[] } | { error: CsvSyntax } {
  const records: CsvRecord[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  const end = text.length;
  if (i >= end) return { records };
  for (;;) {
    const start = line;
    const fields: string[] = [];
    for (;;) {
      let value = "";
      if (text[i] === '"') {
        const opened = line;
        i++;
        for (;;) {
          if (i >= end) return { error: { line: opened, record: records.length + 1, field: fields.length + 1, reason: "unterminated-quote" } };
          const char = text[i]!;
          if (char === '"') {
            if (text[i + 1] === '"') {
              value += '"';
              i += 2;
              continue;
            }
            i++;
            break;
          }
          if (char === "\r" || char === "\n") {
            value += "\n";
            i += char === "\r" && text[i + 1] === "\n" ? 2 : 1;
            line++;
            continue;
          }
          value += char;
          i++;
        }
        if (i < end && text[i] !== delimiter && text[i] !== "\r" && text[i] !== "\n") {
          return { error: { line, record: records.length + 1, field: fields.length + 1, reason: "text-after-quote" } };
        }
      } else {
        const from = i;
        while (i < end && text[i] !== delimiter && text[i] !== "\r" && text[i] !== "\n") {
          if (text[i] === '"') return { error: { line, record: records.length + 1, field: fields.length + 1, reason: "stray-quote" } };
          i++;
        }
        value = text.slice(from, i);
      }
      fields.push(value);
      if (i < end && text[i] === delimiter) {
        i++;
        continue;
      }
      break;
    }
    records.push({ line: start, fields });
    if (i >= end) break;
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    line++;
    if (i >= end) break;
  }
  return { records };
}

function quote(field: string): string {
  return /[",\r\n]/.test(field) || /^\s|\s$/.test(field) ? '"' + field.replace(/"/g, '""') + '"' : field;
}

export function writeCsv(rows: readonly (readonly string[])[], bom = false): string {
  return (bom ? "\ufeff" : "") + rows.map(row => row.map(quote).join(",") + "\r\n").join("");
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const RISKY = [
  /^[=+\-@\t\r\n']/,
  /^[0-9.,]+(?:[eE][+-]?[0-9]+)?%?$/,
  /^[0-9]+ [0-9]+\/[0-9]+$/,
  /^[$\u00a3\u00a5\u20ac]/,
  /^[0-9]{1,4}[-/.][0-9]{1,2}(?:[-/.][0-9]{1,4})?(?:[T ][0-9:]+.*)?$/,
  /^[0-9]{1,2}:[0-9]{2}/,
  new RegExp("^" + MONTH + "[-/. ]?[0-9]", "i"),
  new RegExp("^[0-9]{1,4}[-/. ]?" + MONTH + "(?:[-/. ]?[0-9]{1,4})?$", "i"),
  /^\([0-9.,]+\)$/,
  /^[0-9.,]+[-+]$/,
  /^(?:true|false)$/i,
];

export function risky(text: string): boolean {
  return RISKY.some(pattern => pattern.test(text));
}

export function protect(text: string): string {
  return risky(text) ? "'" + text : text;
}

export function unprotect(text: string): string {
  return text.startsWith("'") && risky(text.slice(1)) ? text.slice(1) : text;
}
