// The rows of a .csv or .tsv file: quoted cells, line breaks inside them, and whichever sign stands between the cells.

const SIGNS = [",", ";", "\t", "|"];

/** The sign the first line has most of, outside of quotes. */
function signOf(text: string) {
  const line = text.slice(0, 20_000).replace(/"(?:[^"]|"")*"/g, "").split(/\r?\n/, 1)[0];
  return SIGNS.reduce((best, s) => (line.split(s).length > line.split(best).length ? s : best));
}

/** At most `max` rows, and whether there are more. Empty lines are left out. */
export function csvRows(text: string, max: number): { rows: string[][]; more: boolean } {
  const sign = signOf(text), rows: string[][] = [];
  let row: string[] = [], i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    let cell = "";
    if (text[i] === '"') {
      // Up to the quote that closes it; two in a row are one.
      let end = text.indexOf('"', i + 1);
      while (end >= 0 && text[end + 1] === '"') end = text.indexOf('"', end + 2);
      if (end < 0) end = text.length;
      cell = text.slice(i + 1, end).replace(/""/g, '"');
      i = end + 1;
    }
    const from = i;
    while (i < text.length && text[i] !== sign && text[i] !== "\n" && text[i] !== "\r") i++;
    row.push(cell + text.slice(from, i));
    if (text[i] === sign) {
      i++;
      if (i < text.length) continue;
      row.push("");
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    if (row.length > 1 || row[0].trim()) rows.push(row);
    row = [];
    if (rows.length === max) return { rows, more: !!text.slice(i, i + 4096).trim() };
  }
  return { rows, more: false };
}

/** No number is longer. (A long cell full of spaces would keep the pattern busy for minutes.) */
const LONG = 40;
const NUMBER = /^[-+(]?\s*[$€£¥]?\s*[-+]?\d[\d.,'\s]*(?:\s*[%$€£¥)]|\s*°?[CF])?$/;
const isNumber = (cell: string) => cell.length <= LONG && NUMBER.test(cell);
/** How many cells the longest row has. */
export const widest = (rows: string[][]) => rows.reduce((n, r) => Math.max(n, r.length), 0);
/** Which of the first `most` columns hold numbers only: they stand on the right. */
export function numberColumns(rows: string[][], most = Infinity): boolean[] {
  return Array.from({ length: Math.min(widest(rows), most) }, (_, c) => {
    const cells = rows.map((r) => r[c]?.trim()).filter(Boolean);
    return cells.length > 0 && cells.every((x) => isNumber(x!));
  });
}
/** How much a cell of such a column is: "$1,234.50", "(12)", "1.234,56 €". */
function amount(cell: string) {
  const digits = cell.replace(/[^\d.,]/g, ""), at = Math.max(digits.lastIndexOf("."), digits.lastIndexOf(","));
  // The last sign has the decimals behind it, unless it is there twice, or a comma with three digits: those are thousands.
  const cents = at >= 0 && digits.indexOf(digits[at]) === at && !(digits[at] === "," && digits.length - at === 4);
  const n = cents ? Number(`${digits.slice(0, at).replace(/\D/g, "")}.${digits.slice(at + 1).replace(/\D/g, "")}`) : Number(digits.replace(/\D/g, ""));
  return /^\D*[-(]/.test(cell) ? -n : n;
}

const DAY = /^(\d{1,2})(?:\/(\d{1,2})\/(\d{4}|\d{2})|([.-])(\d{1,2})\4(\d{4}))(?!\d)/;
/** Days written as 12/23/2026 or 23.12.2026 as numbers that grow with time. The number that goes past 12 is the day; if none does, a slash means the month comes first. */
function dayOf(cells: string[]) {
  const parts = (c: string) => { const [, a, b, year, , d, long] = DAY.exec(c)!; return [Number(a), Number(b ?? d), Number(year ?? long)]; };
  const all = cells.map(parts);
  const monthFirst = all.some((p) => p[1] > 12) || (cells[0].includes("/") && !all.some((p) => p[0] > 12));
  return (c: string) => { const [a, b, year] = parts(c); return year * 10_000 + (monthFirst ? a * 100 + b : b * 100 + a); };
}

/** The rows in the order of one column: numbers and days by what they are, words as a dictionary has them (2 before 10).
 *  Empty cells stay last, and equal ones in the file's order. */
export function sortRows(rows: string[][], column: number, down: boolean): string[][] {
  const cells = rows.map((r) => r[column]?.trim() ?? ""), full = cells.filter(Boolean);
  // (Days first: 23.12.2026 would pass for a number.)
  const size = full.length && full.every((c) => DAY.test(c)) ? dayOf(full) : full.every(isNumber) ? amount : undefined;
  const sizes = size && cells.map((c) => (c ? size(c) : 0));
  const { compare } = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const order = (a: number, b: number) => (sizes && sizes[a] - sizes[b]) || (size === amount ? 0 : compare(cells[a], cells[b]));
  return rows.map((_, i) => i)
    .sort((a, b) => Number(!cells[a]) - Number(!cells[b]) || (down ? -1 : 1) * order(a, b) || a - b)
    .map((i) => rows[i]);
}

/** Whether the first row names the columns: no cell of it is a number, and none is empty. */
export const hasHead = (rows: string[][]) => rows.length > 1 && rows[0].every((c) => c.trim() && !isNumber(c.trim()));
