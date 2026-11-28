import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";

export type Flag = { label: string; count: number };
export type Sanitised = { text: string; flags: Flag[]; instructionText?: string };
type Node = DefaultTreeAdapterMap["childNode"];
type Appearance = { color: string; background: string };
type StyleRule = { tag?: string; classes: string[]; ids: string[]; style: Map<string, string> };

const zeroWidth = /[\p{Cf}\u034f\u17b4\u17b5\u180b-\u180d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const mojibake = /\ufffd|(?:Ã|Â)[\u0080-\u00bf]|â(?:€|[\u0080-\u00bf])|ï»¿/gu;
const blocks = new Set(["address", "article", "aside", "blockquote", "br", "div", "dl", "fieldset", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul"]);

function decodeCss(style: string): string {
  return style.replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\([\da-f]{1,6})\s?|\\([^\n])/g, (_, hex: string | undefined, literal: string | undefined) => {
      if (!hex) return literal ?? "";
      const point = Number.parseInt(hex, 16);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }).replace(zeroWidth, "");
}

function declarations(style: string): Map<string, string> {
  const decoded = decodeCss(style).toLowerCase();
  const result = new Map<string, string>();
  const important = new Set<string>();
  for (const part of decoded.split(";")) {
    const split = part.indexOf(":");
    if (split < 0) continue;
    const property = part.slice(0, split).trim();
    const value = part.slice(split + 1).trim();
    const priority = /\s*!\s*important$/.test(value);
    if (!priority && important.has(property)) continue;
    if (priority) important.add(property);
    result.set(property, value.replace(/\s*!\s*important$/, "").trim());
  }
  return result;
}

function stylesheetRules(document: DefaultTreeAdapterMap["document"] | DefaultTreeAdapterMap["documentFragment"]): StyleRule[] {
  const rules: StyleRule[] = [];
  const collect = (node: Node): void => {
    if (!("attrs" in node) || ["template", "noscript", "script"].includes(node.tagName)) return;
    if (node.tagName !== "style") {
      for (const child of node.childNodes) collect(child);
      return;
    }
    const type = node.attrs.find(attr => attr.name === "type")?.value.trim().toLowerCase();
    if (type && type !== "text/css") return;
    const css = decodeCss(node.childNodes.map(child => "value" in child ? child.value : "").join(""));
    for (const [, selectors, declarationsText] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const style = declarations(declarationsText);
      for (const selector of selectors.split(",").map(value => value.trim())) {
        const match = /^(\*|[a-z][\w-]*)?((?:[.#][\p{L}\p{N}_-]+)*)$/iu.exec(selector);
        if (!selector || !match) continue;
        const parts = [...match[2].matchAll(/([.#])([\p{L}\p{N}_-]+)/gu)];
        rules.push({ tag: match[1] === "*" ? undefined : match[1]?.toLowerCase(),
          classes: parts.filter(part => part[1] === ".").map(part => part[2]),
          ids: parts.filter(part => part[1] === "#").map(part => part[2]), style });
      }
    }
  };
  for (const node of document.childNodes) collect(node);
  return rules;
}

const colors: Record<string, string> = { white: "#ffffff", black: "#000000", red: "#ff0000", blue: "#0000ff",
  green: "#008000", gray: "#808080", grey: "#808080", yellow: "#ffff00" };

function color(value: string): string {
  const key = value.trim();
  if (Object.hasOwn(colors, key)) return colors[key];
  if (/^#[\da-f]{3}$/i.test(key)) return "#" + [...key.slice(1)].map(ch => ch + ch).join("");
  if (/^#(?:[\da-f]{3}0|[\da-f]{6}00)$/i.test(key)) return "transparent";
  if (/^#[\da-f]{6}ff$/i.test(key)) return key.slice(0, 7);
  const match = /^rgba?\(\s*(\d+%?)[,\s]+(\d+%?)[,\s]+(\d+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(key);
  if (match?.[4] && zero(match[4])) return "transparent";
  if (match && (!match[4] || ["1", "1.0", "100%"].includes(match[4]))) {
    return "#" + match.slice(1, 4).map(part => Math.round(Math.min(255,
      part.endsWith("%") ? Number.parseFloat(part) * 255 / 100 : Number(part))).toString(16).padStart(2, "0")).join("");
  }
  return key;
}

function zero(value: string): boolean {
  return /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[a-z%]+)?$/.test(value);
}

function offscreen(value: string): boolean {
  const offset = /^(-\d+(?:\.\d+)?)\s*(px|em|rem|vw|vh|%)$/.exec(value);
  return !!offset && Number(offset[1]) <= (offset[2] === "px" ? -500 : offset[2].endsWith("em") ? -30 : -100);
}

function checkAppearance(style: Map<string, string>, parent: Appearance): Appearance & { hidden: boolean } {
  const get = (property: string) => style.get(property) ?? "";
  const backgroundValue = get("background-color") || get("background");
  const background = backgroundValue && !["transparent", "inherit"].includes(backgroundValue)
    ? color(backgroundValue) : parent.background;
  const foreground = get("color") && get("color") !== "inherit" ? color(get("color")) : parent.color;
  const positioning = ["absolute", "fixed", "relative", "sticky"].includes(get("position"));
  const translated = [...get("transform").matchAll(/translate(?:3d|x|y)?\(([^)]+)\)/g)]
    .some(match => match[1].split(/[,\s]+/).some(offscreen));
  const clip = /^rect\(([^)]+)\)$/.exec(get("clip"))?.[1].trim().split(/\s*,\s*|\s+/).map(value =>
    /^-?\d+(?:\.\d+)?(?:px)?$/.test(value) ? Number.parseFloat(value) : NaN);
  const hidden = get("display") === "none" || ["hidden", "collapse"].includes(get("visibility"))
    || get("content-visibility") === "hidden" || zero(get("font-size")) || zero(get("opacity"))
    || offscreen(get("text-indent")) || translated || (positioning && ["left", "right", "top", "bottom"].some(side => offscreen(get(side))))
    || (clip?.length === 4 && (clip[0] >= clip[2] || clip[3] >= clip[1]))
    || /^inset\(\s*(?:50|100)%\s*\)$/.test(get("clip-path"))
    || foreground === "transparent" || foreground === background;
  return { color: foreground, background, hidden };
}

export function sanitise(input: string, html = false, preserveWhitespace = false): Sanitised {
  const counts = new Map<string, number>();
  const flag = (label: string, n = 1) => { if (n) counts.set(label, (counts.get(label) ?? 0) + n); };
  const removeZeroWidth = (text: string) => text.replace(zeroWidth, () => { flag("zero-width characters removed"); return ""; });
  flag("encoding errors detected", [...input.matchAll(mojibake)].length);
  const normalised = removeZeroWidth(input.normalize("NFKC"));
  const document = html ? parse(normalised) : parseFragment(normalised);
  const rules = stylesheetRules(document);
  const text: string[] = [];
  const instructionText: string[] = [];
  let hasButtonLabel = false;
  const visit = (node: Node, covered: boolean, parent: Appearance, inButton = false): void => {
    if (node.nodeName === "#comment") { flag("HTML comments removed"); return; }
    if ("value" in node && node.nodeName === "#text") {
      const visible = removeZeroWidth(node.value.normalize("NFKC"));
      if (!covered) {
        text.push(visible);
        if (!inButton) instructionText.push(visible);
      }
      return;
    }
    if (!("attrs" in node)) return;
    flag("HTML attributes removed", node.attrs.length);
    const attrs = new Map(node.attrs.map(({ name, value }) => [name, removeZeroWidth(value.normalize("NFKC"))]));
    const tag = node.tagName;
    const stripped = ["script", "style", "meta", "title", "template", "noscript"].includes(tag);
    if (stripped) flag(`HTML ${tag} elements removed`);
    const classes = new Set(attrs.get("class")?.split(/\s+/) ?? []);
    const matching = rules.filter(rule => (!rule.tag || rule.tag === tag) && rule.ids.every(id => id === attrs.get("id"))
      && rule.classes.every(name => classes.has(name)));
    const inline = declarations(attrs.get("style") ?? "");
    const fromStylesheet = checkAppearance(new Map(matching.flatMap(rule => [...rule.style])), parent);
    const appearance = checkAppearance(new Map([...matching.flatMap(rule => [...rule.style]), ...inline]), parent);
    const hiddenByRule = matching.length > 0 && (fromStylesheet.hidden || (appearance.hidden && !checkAppearance(inline, parent).hidden)
      || matching.some(rule => checkAppearance(rule.style, parent).hidden));
    const hidden = !stripped && (attrs.has("hidden") || attrs.get("aria-hidden")?.toLowerCase() === "true"
      || (tag === "input" && attrs.get("type")?.trim().toLowerCase() === "hidden") || appearance.hidden || hiddenByRule);
    if (!covered && hidden) flag(hiddenByRule ? "hidden HTML text removed (stylesheet rule)" : "hidden HTML text removed");
    const omit = covered || stripped || hidden || tag === "head";
    const paragraph = html && !omit && blocks.has(tag);
    const button = !omit && !inButton && (tag === "button" || attrs.get("role")?.trim().toLowerCase() === "button");
    hasButtonLabel ||= button;
    if (paragraph) text.push("\n");
    if (button || (paragraph && !inButton)) instructionText.push("\n");
    for (const child of node.childNodes) visit(child, omit, appearance, inButton || button);
    if (tag === "template" && "content" in node) {
      for (const child of (node.content as DefaultTreeAdapterMap["documentFragment"]).childNodes) visit(child, true, appearance);
    }
    if (paragraph) text.push("\n");
    if (button || (paragraph && !inButton)) instructionText.push("\n");
  };
  for (const node of document.childNodes) visit(node, false, { color: "#000000", background: "#ffffff" });
  const visible = text.join("");
  return { text: preserveWhitespace ? visible : visible.trim(), flags: [...counts].map(([label, count]) => ({ label, count })),
    ...(hasButtonLabel ? { instructionText: instructionText.join("").trim() } : {}) };
}
