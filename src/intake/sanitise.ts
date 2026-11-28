import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";

export type Flag = { label: string; count: number };
export type Sanitised = { text: string; flags: Flag[] };
type Node = DefaultTreeAdapterMap["childNode"];
type Appearance = { color: string; background: string };

const zeroWidth = /[\p{Cf}\u034f\u17b4\u17b5\u180b-\u180d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const mojibake = /\ufffd|(?:Ã|Â)[\u0080-\u00bf]|â(?:€|[\u0080-\u00bf])|ï»¿/gu;
const blocks = new Set(["address", "article", "aside", "blockquote", "br", "div", "dl", "fieldset", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul"]);

function declarations(style: string): Map<string, string> {
  const decoded = style.toLowerCase().replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\([\da-f]{1,6})\s?|\\([^\n])/g, (_, hex: string | undefined, literal: string | undefined) => {
      if (!hex) return literal ?? "";
      const point = Number.parseInt(hex, 16);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }).replace(zeroWidth, "");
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

const colors: Record<string, string> = { white: "#ffffff", black: "#000000", red: "#ff0000", blue: "#0000ff",
  green: "#008000", gray: "#808080", grey: "#808080", yellow: "#ffff00" };

function color(value: string): string {
  const key = value.trim();
  if (Object.hasOwn(colors, key)) return colors[key];
  if (/^#[\da-f]{3}$/i.test(key)) return "#" + [...key.slice(1)].map(ch => ch + ch).join("");
  if (/^#[\da-f]{6}ff$/i.test(key)) return key.slice(0, 7);
  const match = /^rgba?\(\s*(\d+%?)[,\s]+(\d+%?)[,\s]+(\d+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(key);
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
  const hidden = get("display") === "none" || ["hidden", "collapse"].includes(get("visibility"))
    || get("content-visibility") === "hidden" || zero(get("font-size")) || zero(get("opacity"))
    || offscreen(get("text-indent")) || translated || (positioning && ["left", "right", "top", "bottom"].some(side => offscreen(get(side))))
    || /^rect\(\s*0(?:px)?(?:\s*,?\s*0(?:px)?){3}\s*\)$/.test(get("clip"))
    || /^inset\(\s*(?:50|100)%\s*\)$/.test(get("clip-path"))
    || foreground === "transparent" || foreground === background;
  return { color: foreground, background, hidden };
}

export function sanitise(input: string, html = false): Sanitised {
  const counts = new Map<string, number>();
  const flag = (label: string, n = 1) => { if (n) counts.set(label, (counts.get(label) ?? 0) + n); };
  const removeZeroWidth = (text: string) => text.replace(zeroWidth, () => { flag("zero-width characters removed"); return ""; });
  flag("encoding errors detected", [...input.matchAll(mojibake)].length);
  const normalised = removeZeroWidth(input.normalize("NFKC"));
  const text: string[] = [];
  const visit = (node: Node, covered: boolean, parent: Appearance): void => {
    if (node.nodeName === "#comment") { flag("HTML comments removed"); return; }
    if ("value" in node && node.nodeName === "#text") {
      const visible = removeZeroWidth(node.value.normalize("NFKC"));
      if (!covered) text.push(visible);
      return;
    }
    if (!("attrs" in node)) return;
    flag("HTML attributes removed", node.attrs.length);
    const attrs = new Map(node.attrs.map(({ name, value }) => [name, removeZeroWidth(value.normalize("NFKC"))]));
    const tag = node.tagName;
    const stripped = ["script", "style", "meta", "title", "template", "noscript"].includes(tag);
    if (stripped) flag(`HTML ${tag} elements removed`);
    const appearance = checkAppearance(declarations(attrs.get("style") ?? ""), parent);
    const hidden = !stripped && (attrs.has("hidden") || attrs.get("aria-hidden")?.toLowerCase() === "true" || appearance.hidden);
    if (!covered && hidden) flag("hidden HTML text removed");
    const omit = covered || stripped || hidden || tag === "head";
    const paragraph = html && !omit && blocks.has(tag);
    if (paragraph) text.push("\n");
    for (const child of node.childNodes) visit(child, omit, appearance);
    if (tag === "template" && "content" in node) {
      for (const child of (node.content as DefaultTreeAdapterMap["documentFragment"]).childNodes) visit(child, true, appearance);
    }
    if (paragraph) text.push("\n");
  };
  const document = html ? parse(normalised) : parseFragment(normalised);
  for (const node of document.childNodes) visit(node, false, { color: "#000000", background: "#ffffff" });
  const visible = text.join("").trim();
  flag("instruction-like text flagged", [...visible.matchAll(/\b(?:ignore|disregard|override|forget)\b[^.\n]{0,70}\b(?:instructions?|polic(?:y|ies)|system prompt)\b/gi)].length);
  return { text: visible, flags: [...counts].map(([label, count]) => ({ label, count })) };
}
