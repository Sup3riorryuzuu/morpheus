// Safe expression evaluator: recursive descent over a fixed grammar. No eval, no Function.
// Grammar:  expr   := term (('+'|'-') term)*
//           term   := unary (('*'|'/'|'%') unary)*
//           unary  := ('-'|'+') unary | power
//           power  := atom ('^' unary)?          (right associative; -2^2 = -4)
//           atom   := number | ident | ident '(' args ')' | '(' expr ')'
// NOT implemented yet: unit-aware arithmetic (planned, see docs/STATUS.md).

const CONSTANTS = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };
const FUNCTIONS = {
  sqrt: [1, Math.sqrt], cbrt: [1, Math.cbrt], abs: [1, Math.abs],
  sin: [1, Math.sin], cos: [1, Math.cos], tan: [1, Math.tan],
  asin: [1, Math.asin], acos: [1, Math.acos], atan: [1, Math.atan], atan2: [2, Math.atan2],
  sinh: [1, Math.sinh], cosh: [1, Math.cosh], tanh: [1, Math.tanh],
  ln: [1, Math.log], log10: [1, Math.log10], log2: [1, Math.log2], exp: [1, Math.exp],
  floor: [1, Math.floor], ceil: [1, Math.ceil], round: [1, Math.round],
  pow: [2, Math.pow], min: [-1, Math.min], max: [-1, Math.max],
  fact: [1, factorial],
};
const MAX_LENGTH = 1000;
const MAX_DEPTH = 100;

function factorial(n) {
  if (!Number.isInteger(n) || n < 0 || n > 170) throw new CalcError("fact() needs an integer from 0 to 170");
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

export class CalcError extends Error {
  constructor(message) {
    super(message);
    this.name = "CalcError";
  }
}

function tokenize(src) {
  const tokens = [];
  const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/%^(),]))/y;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) throw new CalcError(`unexpected character "${src.slice(pos).trim()[0]}" at position ${pos}`);
    if (m[1] !== undefined) tokens.push({ t: "num", v: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ t: "id", v: m[2] });
    else tokens.push({ t: "op", v: m[3] });
    pos = re.lastIndex;
  }
  return tokens;
}

export function calculate(expression, variables = {}) {
  if (typeof expression !== "string" || !expression.trim()) throw new CalcError("expression must be a non-empty string");
  if (expression.length > MAX_LENGTH) throw new CalcError(`expression longer than ${MAX_LENGTH} characters`);
  for (const [k, v] of Object.entries(variables)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new CalcError(`invalid variable name "${k}"`);
    if (typeof v !== "number" || !Number.isFinite(v)) throw new CalcError(`variable "${k}" must be a finite number`);
    if (k in FUNCTIONS) throw new CalcError(`variable "${k}" shadows a function`);
  }
  const tokens = tokenize(expression);
  let i = 0;
  let depth = 0;
  const peek = () => tokens[i];
  const take = () => tokens[i++];
  const isOp = (v) => peek()?.t === "op" && peek().v === v;
  const expect = (v) => {
    if (!isOp(v)) throw new CalcError(`expected "${v}"${peek() ? ` but found "${peek().v}"` : " but the expression ended"}`);
    i++;
  };

  function expr() {
    let left = term();
    while (isOp("+") || isOp("-")) left = take().v === "+" ? left + term() : left - term();
    return left;
  }
  function term() {
    let left = unary();
    while (isOp("*") || isOp("/") || isOp("%")) {
      const op = take().v;
      const right = unary();
      if ((op === "/" || op === "%") && right === 0) throw new CalcError("division by zero");
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  }
  function unary() {
    if (++depth > MAX_DEPTH) throw new CalcError("expression nested too deeply");
    try {
      if (isOp("-")) { take(); return -unary(); }
      if (isOp("+")) { take(); return unary(); }
      return power();
    } finally {
      depth--;
    }
  }
  function power() {
    const base = atom();
    if (isOp("^")) { take(); return Math.pow(base, unary()); }
    return base;
  }
  function atom() {
    const tok = take();
    if (!tok) throw new CalcError("unexpected end of expression");
    if (tok.t === "num") return tok.v;
    if (tok.t === "op" && tok.v === "(") {
      if (++depth > MAX_DEPTH) throw new CalcError("expression nested too deeply");
      const value = expr();
      expect(")");
      depth--;
      return value;
    }
    if (tok.t === "id") {
      if (isOp("(")) {
        take();
        const fn = Object.hasOwn(FUNCTIONS, tok.v) ? FUNCTIONS[tok.v] : undefined;
        if (!fn) throw new CalcError(`unknown function "${tok.v}"`);
        const args = [];
        if (!isOp(")")) {
          args.push(expr());
          while (isOp(",")) { take(); args.push(expr()); }
        }
        expect(")");
        const [arity, impl] = fn;
        if (arity >= 0 && args.length !== arity) throw new CalcError(`${tok.v}() takes ${arity} argument(s), got ${args.length}`);
        if (arity < 0 && args.length === 0) throw new CalcError(`${tok.v}() needs at least one argument`);
        return impl(...args);
      }
      if (Object.hasOwn(variables, tok.v)) return variables[tok.v];
      if (Object.hasOwn(CONSTANTS, tok.v)) return CONSTANTS[tok.v];
      throw new CalcError(`unknown name "${tok.v}"`);
    }
    throw new CalcError(`unexpected "${tok.v}"`);
  }

  const result = expr();
  if (i < tokens.length) throw new CalcError(`unexpected "${peek().v}"`);
  if (!Number.isFinite(result)) throw new CalcError("result is not a finite number");
  return result;
}
