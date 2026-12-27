const BASIC_HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#039;": "'",
  "&#39;": "'",
  "&apos;": "'",
};

const DANGEROUS_HTML_BLOCK_PATTERN =
  /<\s*(script|style|iframe|object|embed|link|meta|base)(?=[\s>/])[^<>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const DANGEROUS_HTML_TAG_PATTERN =
  /<\s*\/?\s*(script|style|iframe|object|embed|link|meta|base)(?=[\s>/])[^<>]*>/gi;

/**
 * Escape HTML text characters.
 */
export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Escape HTML attribute characters.
 */
export function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Repeatedly strip dangerous raw HTML blocks/tags until no nested tag reconstructions remain.
 */
export function stripDangerousHtmlBlocks(input: string): string {
  let previous: string;
  let current = input;
  do {
    previous = current;
    current = current.replace(DANGEROUS_HTML_BLOCK_PATTERN, "");
  } while (current !== previous);

  do {
    previous = current;
    current = current.replace(DANGEROUS_HTML_TAG_PATTERN, "");
  } while (current !== previous);

  return current;
}

/**
 * Repeatedly strip HTML tags until the output reaches a fixed point.
 */
export function stripHtmlTags(input: string): string {
  let previous: string;
  let current = input;
  do {
    previous = current;
    current = current.replace(/<[^<>]*>/g, "");
  } while (current !== previous);
  return current;
}

/**
 * Decode standard (and optionally numeric) HTML entities in a single pass
 * to prevent double-unescaping sequences such as `&amp;lt;`.
 */
export function decodeHtmlEntities(
  value: string,
  options?: { numeric?: boolean },
): string {
  const pattern = options?.numeric
    ? /&(?:amp|lt|gt|quot|#0?39|apos|#\d+|#x[0-9a-f]+);/gi
    : /&(?:amp|lt|gt|quot|#0?39|apos);/gi;

  return value.replace(pattern, (entity) => {
    const lower = entity.toLowerCase();
    if (lower in BASIC_HTML_ENTITIES) {
      return BASIC_HTML_ENTITIES[lower];
    }
    if (options?.numeric && lower.startsWith("&#x")) {
      const parsed = Number.parseInt(lower.slice(3, -1), 16);
      return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff
        ? String.fromCodePoint(parsed)
        : "";
    }
    if (options?.numeric && lower.startsWith("&#")) {
      const parsed = Number(lower.slice(2, -1));
      return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff
        ? String.fromCodePoint(parsed)
        : "";
    }
    return entity;
  });
}

/**
 * Generate a URL-safe slug from heading inner HTML.
 */
export function slugifyHeadingHtml(innerHtml: string): string {
  return stripHtmlTags(innerHtml)
    .toLowerCase()
    .replace(/[^\w]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
