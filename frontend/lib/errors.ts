// Turns raw backend / library error text into a short message a user can act on.
// Order matters: the first matching rule wins. Raw text is still in the server logs.
const RULES: [RegExp, string][] = [
  [/not reachable|failed to fetch|networkerror|load failed/i, "The document service isn't running. Check System health, then try again."],
  [/private network|only http/i, "Only public web links (http or https) can be added."],
  [/readable text on that page/i, "No readable text was found on that page. It may need a login or load its content with JavaScript."],
  [/open that link|valid url/i, "That link couldn't be opened. Check the address, and that it doesn't need a login."],
  [/unsupported file type/i, "That file type isn't supported. Use a PDF, image (PNG, JPG, WebP), text file or web page."],
  [/vision model is not/i, "Reading images isn't set up on this computer. See \"Images\" in the README."],
  [/vision model could not/i, "That image couldn't be read. Try saving it again as a PNG or JPG."],
  [/chroma/i, "The search database (Chroma) isn't running. Check System health, then try again."],
  [/extract text/i, "No readable text was found — if this is a scanned PDF, upload its pages as images instead."],
  [/xref|invalid (pdf|number)|formaterror|unexpected/i, "This PDF looks damaged or uses an unsupported format. Remove it and upload a re-exported copy."],
  [/10 ?mb|too large|file size/i, "That file is too large (maximum 10 MB)."],
  [/not allowed:/i, "The gateway's policy doesn't allow this request."],
  [/monthly budget/i, "The monthly budget for AI answers is used up."],
  [/key is not valid|GATEWAY_API_KEY/i, "The gateway doesn't accept Daksha's key. Check GATEWAY_API_KEY in .env."],
  [/can't be (done|checked|recorded) right now/i, "The AI gateway can't take questions right now. Try again in a moment."],
  [/connection error|econnrefused|fetch failed|\b50[234]\b/i, "An AI model isn't running. Check System health, then try again."],
];

export function friendlyError(raw?: string | null): string {
  const text = raw ?? "";
  return RULES.find(([re]) => re.test(text))?.[1] ?? "Something went wrong. Please try again.";
}
