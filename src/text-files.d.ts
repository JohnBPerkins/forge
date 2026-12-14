// Files embedded as text with `import x from "…" with { type: "text" }`.
declare module "*.dockerfile" {
  const text: string;
  export default text;
}
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.scm" {
  const text: string;
  export default text;
}
// Files embedded whole with `import path from "…" with { type: "file" }`: the path to read them from, inside a compiled binary too.
declare module "*.wasm" {
  const path: string;
  export default path;
}
