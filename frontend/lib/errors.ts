// Turns raw backend / library error text into a short message a user can act on.
// Order matters: the first matching rule wins. Raw text is still in the server logs.
const RULES: [RegExp, string][] = [
  [/not reachable|failed to fetch|networkerror|load failed/i, "The document service isn't running. Check System health, then try again."],
  [/chroma/i, "The search database (Chroma) isn't running. Check System health, then try again."],
  [/extract text/i, "No readable text was found — this looks like a scanned (image-only) PDF. Try a text-based PDF."],
  [/xref|invalid (pdf|number)|formaterror|unexpected/i, "This PDF looks damaged or uses an unsupported format. Remove it and upload a re-exported copy."],
  [/10 ?mb|too large|file size/i, "That file is too large (maximum 10 MB)."],
  [/connection error|econnrefused|fetch failed|\b50[234]\b/i, "An AI model isn't running. Check System health, then try again."],
];

export function friendlyError(raw?: string | null): string {
  const text = raw ?? "";
  return RULES.find(([re]) => re.test(text))?.[1] ?? "Something went wrong. Please try again.";
}
