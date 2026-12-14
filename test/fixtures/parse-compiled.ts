/**
 * Compiled with `bun build --compile` by test/core/nav-compiled.test.ts and
 * run from a folder with nothing else in it: parses a small TypeScript file
 * with the embedded tree-sitter runtime and grammar, and prints its first
 * definition as JSON.
 */
import { parseSymbols } from "../../src/core/nav";

const source = "export class Greeter {\n  greet(name: string): string {\n    return `hello ${name}`;\n  }\n}\n";
const symbols = await parseSymbols("typescript", source);
console.log(JSON.stringify(symbols.find((s) => s.role === "def" && s.kind === "method")));
