import { Marked, type MarkedExtension } from "marked";

const escapeHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** As GitHub names the sections of a file, so an address can be guessed from the heading. */
const slugOf = (heading: string) =>
    heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .trim()
        .replace(/\s/g, "-");

/** Ids the page around the text uses itself. */
const TAKEN = ["main", "root"];

const options = {
    gfm: true,
    renderer: {
        html: ({ text }) => escapeHtml(text),
        code: ({ text, lang }) => {
            const label = (lang ?? "").split(/\s/)[0] || "text";
            return `<div class="code not-prose"><div class="code-head"><span>${escapeHtml(label)}</span><button type="button" class="code-copy" data-copy-code aria-live="polite">Copy</button></div><pre tabindex="0"><code>${escapeHtml(text)}</code></pre></div>`;
        },
    },
} satisfies MarkedExtension;

const plain = new Marked(options);

const draw = (marked: Marked, source: string): string =>
    marked
        .parse(source, { async: false })
        .replaceAll("<table>", '<div class="table-wrap"><table>')
        .replaceAll("</table>", "</table></div>");

export const renderMarkdown = (source: string): string => draw(plain, source);

/** For a page of its own: each heading has an id that a link can point to. */
export const renderPage = (source: string): string => {
    const used = new Set(TAKEN);
    const withIds = new Marked(options, {
        renderer: {
            heading({ tokens, depth }) {
                const slug = slugOf(this.parser.parseInline(tokens, this.parser.textRenderer));
                let id = slug;
                for (let n = 1; used.has(id); n++) id = `${slug}-${n}`;
                used.add(id);
                return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
            },
        },
    });
    return draw(withIds, source);
};
