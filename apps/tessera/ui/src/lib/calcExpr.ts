// A calc is parsed once. Expressions close over other expressions, never over DOM
// or model-supplied objects. Names are resolved only in the block's numeric map.
export type Expr = (values: ReadonlyMap<string, number>) => number;
export const identifier = (s: unknown): s is string =>
  typeof s === "string" && /^[a-z][a-z0-9_]{0,15}$/.test(s) && s !== "constructor";

// Positive payment for a positive balance. Avoid cancellation for tiny rates.
function pmt(rate: number, n: number, principal: number) {
  if (n <= 0 || rate <= -1) return NaN;
  return rate === 0 ? principal / n : principal * rate / -Math.expm1(-n * Math.log1p(rate));
}

const functions = new Map<string, (...args: number[]) => number>([
  ["min", Math.min], ["max", Math.max], ["round", Math.round], ["floor", Math.floor],
  ["ceil", Math.ceil], ["abs", Math.abs], ["sqrt", Math.sqrt], ["pow", Math.pow],
  ["log", Math.log10], ["ln", Math.log], ["exp", Math.exp], ["pmt", pmt],
  ["clamp", (x, lo, hi) => Math.max(lo, Math.min(hi, x))],
]);

const precedence = new Map<string, number>([
  ["||", 1], ["&&", 2], ["==", 3], ["!=", 3], ["<", 4], [">", 4], ["<=", 4], [">=", 4],
  ["+", 5], ["-", 5], ["*", 6], ["/", 6], ["%", 6], ["^", 7],
]);

function binary(op: string, left: Expr, right: Expr): Expr {
  return values => {
    const a = left(values);
    if (!Number.isFinite(a)) return NaN;
    if (op === "&&" && !a) return 0;
    if (op === "||" && a) return 1;
    const b = right(values);
    if (!Number.isFinite(b)) return NaN;
    switch (op) {
      case "+": return a + b;
      case "-": return a - b;
      case "*": return a * b;
      case "/": return b === 0 ? NaN : a / b;
      case "%": return a % b;
      case "^": return a ** b;
      case "<": return +(a < b);
      case "<=": return +(a <= b);
      case ">": return +(a > b);
      case ">=": return +(a >= b);
      case "==": return +(a === b);
      case "!=": return +(a !== b);
      default: return +!!b; // && or ||, after short-circuiting
    }
  };
}

function invalid(): never { throw new SyntaxError("Invalid calc expression"); }

type Node = { read: Expr; depth: number };
function node(read: Expr, ...children: Node[]): Node {
  const depth = children.length ? 1 + Math.max(...children.map(c => c.depth)) : 0;
  if (depth > 32) invalid();
  return { read, depth };
}

/** Throws on malformed input, including unknown names in unreachable branches. */
export function parseExpr(source: unknown, names: ReadonlySet<string>): Expr {
  if (typeof source !== "string" || source.length > 200) invalid();
  const tokens = source.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[a-z][a-z0-9_]*|<=|>=|==|!=|&&|\|\||\S/g) ?? [];
  let i = 0;
  function take(token: string) {
    if (tokens[i] !== token) return false;
    i++;
    return true;
  }
  function primary(): Node {
    if (take("(")) {
      const inner = expression();
      if (!take(")")) invalid();
      return node(inner.read, inner);
    }
    const token = tokens[i++];
    if (token === "-" || token === "!") {
      const arg = expression(7); // exponentiation binds tighter than negation
      return node(values => {
        const x = arg.read(values);
        return !Number.isFinite(x) ? NaN : token === "-" ? -x : +!x;
      }, arg);
    }
    if (identifier(token)) {
      if (!take("(")) {
        if (!names.has(token)) invalid();
        return node(values => values.get(token) ?? NaN);
      }
      const fn = functions.get(token);
      if (!fn) invalid();
      const args = [expression()];
      while (take(",")) args.push(expression());
      if (!take(")") || (token !== "min" && token !== "max" && args.length !== fn.length)) invalid();
      return node(values => {
        const xs = args.map(arg => arg.read(values));
        return xs.every(Number.isFinite) ? fn(...xs) : NaN;
      }, ...args);
    }
    const n = Number(token);
    if (!Number.isFinite(n)) invalid();
    return node(() => n);
  }
  function expression(min = 0): Node {
    let result = primary();
    while (true) {
      const op = tokens[i];
      const rank = precedence.get(op);
      if (!rank || rank < min) break;
      i++;
      const rhs = expression(op === "^" ? rank : rank + 1);
      result = node(binary(op, result.read, rhs.read), result, rhs);
    }
    if (min === 0 && take("?")) {
      const condition = result, yes = expression();
      if (!take(":")) invalid();
      const no = expression();
      return node(values => {
        const test = condition.read(values);
        return Number.isFinite(test) ? (test ? yes : no).read(values) : NaN;
      }, condition, yes, no);
    }
    return result;
  }
  const root = expression();
  if (i !== tokens.length) invalid();
  return root.read;
}
