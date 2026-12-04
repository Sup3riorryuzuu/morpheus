// Minimal, strict JSONC reader: JSON plus `//` and `/* */` comments and trailing commas.
//
// The MORPHEUS configuration sources are .jsonc because they carry provenance comments. This
// parser is deliberately small and dependency-free (ADR-004) and is stricter than a generic
// comment stripper: it tracks string state and escapes, so a `//` inside a string is never
// treated as a comment, and it refuses unterminated comments or strings instead of guessing.

export class JsoncError extends Error {
  constructor(message, source) {
    super(source ? `${source}: ${message}` : message);
    this.name = "JsoncError";
  }
}

/** Remove comments and trailing commas without touching string contents. */
export function stripJsonc(text, source = "jsonc") {
  if (typeof text !== "string") throw new JsoncError("input must be a string", source);
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        // Copy the escaped character verbatim so \" and \\ are preserved.
        if (i + 1 >= text.length) throw new JsoncError("unterminated escape in string", source);
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new JsoncError("unterminated block comment", source);
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  if (inString) throw new JsoncError("unterminated string", source);
  // Trailing commas: a comma followed only by whitespace and a closing brace or bracket.
  out = out.replace(/,(\s*[}\]])/g, "$1");
  return out;
}

/** Parse JSONC text. Throws JsoncError with the source name for every failure. */
export function parseJsonc(text, source = "jsonc") {
  const stripped = stripJsonc(text, source);
  try {
    return JSON.parse(stripped);
  } catch (err) {
    throw new JsoncError(`invalid JSON: ${err.message}`, source);
  }
}

/** Parse a JSONC file's contents from a filesystem path. */
export function parseJsoncFile(readFileSync, path) {
  return parseJsonc(readFileSync(path, "utf8"), path);
}
