export type ProjectionFormat = "html" | "markdown";

export const PROJECTION_PAGE_SPEC = `Create a self-contained README-style HTML page from ONLY the digest below. Never invent PRs, links or statuses. Label unfinished or unknown rollout steps next; omit sections rather than pad them.
Use an eyebrow, h1 and lede, concept or repo cards, diagrams or code explaining the mental model and technical approach, rollout phase cards with done/next/wait pills, a known trade-off warning callout, and a Pull requests table (Repo | PR | What it covers | Status + detail) followed by Status as of the digest date, and a footer. Use inline SVG diagrams with CSS tokens so they work in both themes.
Define CSS tokens on :root, dark overrides under @media (prefers-color-scheme: dark){:root:not([data-theme="light"])} and :root[data-theme="dark"]. Set an explicit body background, max-width about 860px, 16px side gutters, and no horizontal page scroll at phone widths. Google Fonts is the only permitted external stylesheet; no external scripts. The title element must have 2–4 words.
Output exactly one HTML document between <<<PROJECTION_HTML and PROJECTION_HTML>>> and nothing else.`;

export const PROJECTION_DOC_SPEC = `Create a README-style document in GitHub-flavored Markdown from ONLY the digest below. Never invent PRs, links or statuses. Label unfinished or unknown rollout steps next; omit sections rather than pad them.
Start with one # heading of 2–4 words (the page title) and a short lede paragraph. Then cover the concepts or repos involved, the mental model and technical approach, rollout phases, a known trade-off callout as a blockquote, and a Pull requests table (Repo | PR | What it covers | Status + detail) followed by Status as of the digest date.
Use headings, tables and lists. Show status as bold text labels such as **Done**, **Next** or **Waiting**. Draw diagrams as fenced text blocks. No raw HTML, SVG or CSS.
Output exactly one Markdown document between <<<PROJECTION_MD and PROJECTION_MD>>> and nothing else.`;

export function extractProjectionHtml(raw: string): string {
  const marked = raw.match(/<<<PROJECTION_HTML\s*([\s\S]*?)\s*PROJECTION_HTML>>>/i);
  if (marked?.[1]?.trim()) return marked[1].trim();
  const html = raw.match(/(?:<!doctype\s+html\b[^>]*>|<html\b[^>]*>)[\s\S]*<\/html\s*>/i);
  if (html) return html[0];
  throw new Error("Author returned no HTML document");
}

export function extractProjectionMarkdown(raw: string): string {
  const marked = raw.match(/<<<PROJECTION_MD\s*([\s\S]*?)\s*PROJECTION_MD>>>/i);
  if (marked?.[1]?.trim()) return marked[1].trim() + "\n";
  throw new Error("Author returned no Markdown document");
}

export function authoredTitle(body: string, format: ProjectionFormat): string | undefined {
  const match = format === "markdown" ? body.match(/^#[ \t]+(.+?)[ \t#]*$/m) : body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1]?.trim() || undefined;
}
