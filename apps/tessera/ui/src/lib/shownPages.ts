// The web address a program shows in its terminal, found on the device that draws it so that it can be opened
// with one press: a phone has no Ctrl+click, and an address of 400 letters over nine lines can't be pressed at
// all. Nothing here is sent or kept.

export interface ShownRow {
  text: string;
  /** It goes on from the row above (the terminal broke the line). */
  wrapped: boolean;
}

/** What an OSC 8 link leads to (`params;address`; an empty address ends a link). */
export function linkTarget(data: string): string | null {
  const url = data.slice(data.indexOf(";") + 1);
  return /^https:\/\/\S+$/.test(url) ? url : null;
}

/** The last address in plain text, put together again when the terminal or the program itself broke it at the edge. */
export function lastAddress(rows: ShownRow[], cols: number): string | null {
  for (let y = rows.length - 1; y >= 0; y--) {
    const at = rows[y].text.lastIndexOf("https://");
    if (at < 0) continue;
    let url = rows[y].text.slice(at);
    // (A program that breaks its own lines leaves a full row and starts the next one without a space.)
    for (let i = y; !/\s/.test(url) && i + 1 < rows.length && (rows[i + 1].wrapped || rows[i].text.length >= cols); i++) url += rows[i + 1].text;
    url = url.split(/[\s"'<>`]/)[0].replace(/[.,;:!?)\]]+$/, "");
    return url.length > "https://".length ? url : null;
  }
  return null;
}

/** A page of Anthropic's own: the only ones offered as "the sign-in page". */
export function anthropicPage(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}
