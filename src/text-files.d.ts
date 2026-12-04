// Files embedded as text with `import x from "…" with { type: "text" }`.
declare module "*.dockerfile" {
  const text: string;
  export default text;
}
declare module "*.sh" {
  const text: string;
  export default text;
}
