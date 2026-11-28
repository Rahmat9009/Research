const markup = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>[\]"']|"[^"]*"|'[^']*'|\[[\s\S]*?\])*>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/?([a-z][\w:.-]*)(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

const entities: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"' };

export function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "").trim();
}

export function stripMarkup(text: string): string {
  const stripped = text
    .replace(markup, (_token, literal: string | undefined) => literal === undefined ? " " : " " + literal + " ")
    .replace(/&(amp|apos|gt|lt|nbsp|quot|#\d+|#x[\da-f]+);/gi, (entity, name: string) => {
      const key = name.toLowerCase();
      if (!key.startsWith("#")) return entities[key];
      const hex = key.startsWith("#x");
      const codePoint = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint) : entity;
    });
  return normalizeText(stripped).replace(/\s+/gu, " ");
}

export function articleText(xml: string): string {
  const stack: string[] = [];
  const sections: string[] = [];
  let section: { start: number; depth: number } | undefined;
  for (const { 0: token, 2: name, index } of xml.matchAll(markup)) {
    if (!name) continue;
    const tag = name.toLowerCase().split(":").at(-1);
    if (!tag) continue;

    if (token.startsWith("</")) {
      if (stack.at(-1) !== tag) throw new Error("malformed Europe PMC full-text XML");
      if (section?.depth === stack.length) {
        sections.push(xml.slice(section.start, index));
        section = undefined;
      }
      stack.pop();
      continue;
    }

    if (/\/\s*>$/.test(token)) continue;
    if (!section) {
      const article = stack.indexOf("article");
      if (article >= 0) {
        const parent = stack.slice(article + 1).join("/");
        if ((parent === "" && ["article-title", "abstract", "body"].includes(tag)) ||
            (parent === "front/article-meta" && tag === "abstract") ||
            (parent === "front/article-meta/title-group" && tag === "article-title")) {
          section = { start: index + token.length, depth: stack.length + 1 };
        }
      }
    }
    stack.push(tag);
  }
  if (stack.length) throw new Error("malformed Europe PMC full-text XML");
  return stripMarkup(sections.join(" "));
}

export function matchableText(text: string): string {
  return normalizeText(text).replace(/\s+/gu, " ").toLowerCase();
}
