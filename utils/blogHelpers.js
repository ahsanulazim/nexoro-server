import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

const { window } = new JSDOM("");
const DOMPurify = createDOMPurify(window);

const ALLOWED_TAGS = [
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "strike",
  "h1",
  "h2",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "a",
  "img",
  "span",
  "div",
  "sub",
  "sup",
];

const ALLOWED_ATTR = [
  "href",
  "target",
  "rel",
  "src",
  "alt",
  "title",
  "class",
  "width",
  "height",
];

/**
 * Sanitizes rich HTML content from Quill before storage/rendering.
 * Strips script tags, event handlers, javascript: URLs, and unsafe elements.
 */
export const sanitizeBlogHtml = (html = "") => {
  if (typeof html !== "string") return "";
  const normalized = html.replace(/&nbsp;/g, " ").replace(/\u00A0/g, " ");
  return DOMPurify.sanitize(normalized, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input"],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|\/)/i,
  });
};

/**
 * Detects whether Quill HTML has any visible text or embedded image.
 */
export const isRichTextEmpty = (html = "") => {
  if (typeof html !== "string") return true;
  if (/<img\b[^>]*src=/i.test(html)) return false;
  const plain = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\u00A0/g, " ")
    .trim();
  return plain.length === 0;
};

/**
 * Produces a URL-safe slug, supporting Unicode letters/numbers (e.g. Bangla)
 * and stripping leading/trailing hyphens.
 */
export const normalizeSlug = (input = "") => {
  if (typeof input !== "string") return "";
  return input
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
};

/**
 * Escapes special RegExp characters for safe MongoDB regex search.
 */
export const escapeRegex = (str = "") =>
  str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
