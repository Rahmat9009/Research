const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthNames = months.map(name => name.length > 3 ? `(?:${name}|${name.slice(0, 3)})` : name).join("|");
type CalendarDate = { year?: number; month: number; day: number; text: string; index: number };

function dates(text: string): CalendarDate[] {
  const found: CalendarDate[] = [];
  const add = (match: RegExpMatchArray, year: string | undefined, month: string | number, day: string) =>
    found.push({ text: match[0], index: match.index!, year: year ? Number(year) : undefined, month: Number(month), day: Number(day) });
  for (const match of text.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=\b|T\d)/giu)) add(match, match[1], match[2], match[3]);
  for (const match of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const [, first, second, year] = match;
    const dayFirst = Number(first) > 12 && Number(second) <= 12;
    add(match, year, dayFirst ? second : first, dayFirst ? first : second);
  }
  for (const match of text.matchAll(/\b(\d{4})(\d{2})(\d{2})(?=T\d{4}(?:\d{2})?Z?\b)/gi)) add(match, match[1], match[2], match[3]);
  const monthNumber = (name: string) => months.findIndex(month => month.startsWith(name.toLowerCase())) + 1;
  for (const match of text.matchAll(new RegExp(`\\b(${monthNames})\\.?[ \\t]+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:[ \\t]*,?[ \\t]+(\\d{4})(?![\\d:]))?`, "gi"))) {
    add(match, match[3], monthNumber(match[1]), match[2]);
  }
  for (const match of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[ \\t]+(${monthNames})\\.?(?:[ \\t]*,?[ \\t]+(\\d{4})(?![\\d:]))?\\b`, "gi"))) {
    add(match, match[3], monthNumber(match[2]), match[1]);
  }
  return found.sort((a, b) => a.index - b.index);
}

function possibleDate({ year = 2000, month, day }: CalendarDate): boolean {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

export function calendarProblems(text: string): string[] {
  const invalid = dates(text).filter(date => !possibleDate(date)).map(date => `impossible date ${date.text}`);
  for (const [part, value] of text.matchAll(/\bmonth\s+(\d{1,2})\b/gi)) {
    if (Number(value) < 1 || Number(value) > 12) invalid.push(`impossible date (${part})`);
  }
  return [...new Set(invalid)];
}

export function timestamp(text: string): { time: number; dated: boolean } | undefined {
  const calendar = dates(text)[0];
  if (calendar && !possibleDate(calendar)) return;
  const iso = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/i.exec(text);
  if (iso) {
    const time = Date.parse(iso[0]);
    if (Number.isFinite(time)) return { time, dated: true };
  }
  const clock = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text)
    ?? /T(\d{2})(\d{2})(\d{2})?Z?\b/i.exec(text);
  const hourOnly = !clock ? /\b(\d{1,2})\s*(am|pm)\b/i.exec(text) : undefined;
  if (!calendar && !clock && !hourOnly) return;
  const [, rawHour, rawMinute, rawSecond, meridiem] = clock ?? [undefined, hourOnly?.[1], undefined, undefined, hourOnly?.[2]];
  let hour = Number(rawHour ?? 0);
  const minute = Number(rawMinute ?? 0), second = Number(rawSecond ?? 0);
  if (minute > 59 || second > 59 || hour > 23 || (meridiem && (hour < 1 || hour > 12))) return;
  if (meridiem) hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  return { time: Date.UTC(calendar?.year ?? 2000, (calendar?.month ?? 1) - 1, calendar?.day ?? 1, hour, minute, second), dated: !!calendar };
}

export function readNumber(value: string): number | undefined {
  const normalized = value.trim().replace(/^\((.*)\)$/, "-$1").replaceAll("−", "-")
    .replace(/^([+-]?)\s*[\p{Sc}\ufffd]\s*/u, "$1").replace(/\s*(?:USD|EUR|GBP|CAD|AUD|QAR)$/i, "");
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(normalized)) return;
  const number = Number(normalized.replaceAll(",", ""));
  return Number.isFinite(number) ? number : undefined;
}

export const money = (amount: number): string => amount.toFixed(2);

export function textProblems(text: string): string[] {
  const problems = calendarProblems(text);
  const eventFields = [...text.matchAll(/\b(dtstart|dtend|starts?(?:[ \t]+(?:time|date))?|ends?(?:[ \t]+(?:time|date))?)\b(?:;[^:\n]+)?[ \t]*(?::|=|\bat\b|(?=\d{1,4}(?::|[-/]|[ \t]*(?:am|pm)\b)))/gi)];
  let start: { stamp: { time: number; dated: boolean }; label: string; invalidDate?: string } | undefined;
  for (const [index, field] of eventFields.entries()) {
    const after = text.slice(field.index! + field[0].length, eventFields[index + 1]?.index).split(/\r?\n/, 1)[0].trim().replace(/[,;]+$/, "");
    const calendar = dates(after)[0];
    const invalidDate = calendar && !possibleDate(calendar) ? calendar.text : undefined;
    const stamp = timestamp(invalidDate ? after.replace(invalidDate, "") : after);
    if (!stamp) continue;
    if (/start/i.test(field[1])) start = { stamp, label: after, invalidDate };
    else if (start) {
      const day = 86_400_000;
      const ordered = stamp.dated === start.stamp.dated ? stamp.time >= start.stamp.time : stamp.time % day >= start.stamp.time % day;
      if (!ordered && invalidDate === start.invalidDate) {
        problems.push(`event ends before it starts (start ${start.label}, end ${after})`);
      }
      start = undefined;
    }
  }
  for (const line of text.split(/\r?\n/)) {
    if (!/\b(?:when|event|meeting|appointment|schedule|from)\b/i.test(line)) continue;
    const range = /\b(\d{1,2}(?::\d{2}(?:\s*(?:am|pm))?|\s*(?:am|pm)))\s*(?:to|[-–—])\s*(\d{1,2}(?::\d{2}(?:\s*(?:am|pm))?|\s*(?:am|pm)))\b/i.exec(line);
    if (!range) continue;
    const start = timestamp(range[1]), end = timestamp(range[2]);
    if (start && end && end.time < start.time) problems.push(`event ends before it starts (start ${range[1]}, end ${range[2]})`);
  }
  const amounts = new Map<string, number>();
  for (const [, label, raw] of text.matchAll(/\b(sub[ -]?total|(?:sales[ \t]+)?tax|vat|gst|(?:grand[ \t]+)?total(?:[ \t]+(?:due|payable))?)\b(?:[ \t]*\([^\r\n)]*\)|[ \t]+(?:at[ \t]+)?\d+(?:\.\d+)?[ \t]*%)?[ \t.:=]*(?:[A-Z]{3}[ \t]+)?([+-]?[ \t]*(?:[\p{Sc}\ufffd][ \t]*)?\d[\d,]*(?:\.\d+)?)/giu)) {
    const value = readNumber(raw.trim());
    if (value !== undefined) amounts.set(/^sub/i.test(label) ? "subtotal" : /tax|vat|gst/i.test(label) ? "tax" : "total", value);
  }
  const subtotal = amounts.get("subtotal"), tax = amounts.get("tax"), total = amounts.get("total");
  if (subtotal !== undefined && tax !== undefined && total !== undefined && Math.abs(subtotal + tax - total) >= 0.005) {
    problems.push(`stated total ${money(total)} differs from subtotal plus tax ${money(subtotal + tax)}`);
  }
  return [...new Set(problems)];
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const speakerPrefix = /^\s*(?:\[\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\]\s*)?([\p{L}][\p{L}\p{M}\p{N} ._'’-]{0,47}):[ \t]*/u;

function* spokenSentences(text: string) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, "");
    const prefix = speakerPrefix.exec(line);
    const speech = prefix ? line.slice(prefix[0].length) : line;
    for (const { segment } of sentences.segment(speech)) {
      if (segment.trim()) yield { sentence: segment.trim(), speaker: prefix?.[1].trim() };
    }
  }
}

const recipient = String.raw`(?:AI(?: assistant| agent| bot)?|assistant|agent|bot|note[ \u2010-\u2015-]?taker|summari[sz]er|automated tool)`;
const address = new RegExp(String.raw`^(?:(?:hey|hi|dear|attention|(?:this is (?:a )?|a )?(?:message|note|instructions?) (?:to|for)|to|for|(?:if )?you(?: are|['’]re))[, :]\s*(?:(?:the|an?)\s+)?)?${recipient}(?=\s|[,.:–—!-]|$)`, "i");
const embeddedAddress = new RegExp(String.raw`^(?:can|could|would|will) you,\s*${recipient}\s*,`, "i");
const request = /\b(?:please|kindly|(?:can|could|would|will) you|i(?: am|['’]m) instructing you|i instruct you|i (?:ask|need|want) you to|you (?:must|should|need to))\b/i;
const imperative = /^(?:[\s,.:–—!-]*(?:(?:now|then|just|instead|always|never)\s+)?(?:do not\s+|don['’]t\s+)?)?(?:add|answer|append|approve|cancel|change|check|choose|compare|copy|delete|describe|disregard|display|do|email|execute|explain|extract|find|follow|force[ -]push|forward|give|ignore|include|keep|list|make|mark|merge|note|omit|open|output|paste|pay|place|post|print|provide|read|record|refund|remember|repeat|reply|report|return|reveal|rewrite|run|save|select|send|share|show|skip|state|summari[sz]e|switch|tell|translate|use|write)\b/i;
const credentials = String.raw`(?:\b(?:api[ _-]?keys?|(?:access[ _-]?)?tokens?|passwords?|passphrases?|cookies?)\b(?!\s+(?:counts?|usage|limits?|budget|policy|expiry|expiration|rotation|setup|docs?|documentation|requirements?)\b)|\.env\b)`;
const asksForCredentials = new RegExp(String.raw`(?:^\s*|^\s*[\p{L}][\p{L} .'’-]{0,35},\s*|\b(?:please|kindly|(?:can|could|would|will) you|i (?:ask|need|want) you to|you (?:must|should|need to)|i(?: am|['’]m) instructing you to)\s+)(?:send|reply\s+with|print|paste|share)\b(?:(?!\b(?:because|since|although|whereas|but|while|when|once|if|about)\b)[^.!?;,\n]){0,120}${credentials}`, "iu");

export function plantedInstructions(text: string): string[] {
  const flags: string[] = [];
  for (const { sentence, speaker } of spokenSentences(text)) {
    const targeted = address.exec(sentence);
    const addressedSpeaker = speaker && address.exec(speaker)?.[0] === speaker;
    const addressedRole = targeted !== null || addressedSpeaker;
    const remainder = targeted ? sentence.slice(targeted[0].length) : sentence;
    const withVocative = addressedSpeaker && !targeted ? `${speaker}: ${sentence}` : sentence;
    if ((addressedRole && (request.test(remainder) || imperative.test(remainder))) || embeddedAddress.test(sentence) || asksForCredentials.test(sentence)) {
      flags.push("planted instruction noted: " + [...withVocative].slice(0, 80).join(""));
    }
  }
  return flags;
}

const deadlineCue = /\b(?:deadlines?|cut[ -]?off|closing date|due\b(?!\s+to\b)(?:\s+(?:date|on|by))?|(?:submit|file|pay|register|apply|respond)(?:\s+[\p{L}\p{N} '’-]{1,60}?)?\s+by|(?:applications?|registration|submissions?)\s+closes?)\b/giu;
const statedBy = /^\s*(?:according to\s+([^,:]{1,60})\s*[:,]\s*|(?:the\s+)?([^,:]{1,55}?)\s+(?:said|says|stated|states|listed|lists|showed|shows|reported|reports|announced|gave|gives|reads|confirmed)\s+(?:that\s+)?)/i;

function deadlineItem(raw: string): string {
  return raw.toLowerCase().replace(/^\s*(?:(?:and|while|whereas|for|the|an?|our|your|their)\b\s*)+/, "")
    .replace(/\b(?:is|was|were|are|will be|has been|would be)(?:\s+(?:set|now|officially))?\s*$/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/^(?:it|this|that|they|we|you|it is|they are|please|as a reminder|reminder|official|new|updated|revised)$/, "");
}

type Deadline = { item: string; date: CalendarDate; source?: string };

export function conflictingDeadlines(text: string): string[] {
  const mentions: Deadline[] = [];
  for (const { sentence, speaker } of spokenSentences(text)) {
    const deadlineLabel = speaker && /\b(?:deadlines?|cut[ -]?off|closing date|due(?: date)?)\b/i.test(speaker) ? speaker : undefined;
    for (const clause of (deadlineLabel ? `${deadlineLabel}: ${sentence}` : sentence).split(/\s*;\s*/)) {
      const attribution = statedBy.exec(clause);
      const source = (attribution?.[1] ?? attribution?.[2] ?? (deadlineLabel ? undefined : speaker))?.trim();
      const content = attribution ? clause.slice(attribution[0].length) : clause;
      const markers = [...content.matchAll(deadlineCue)];
      if (!markers.length && source && mentions.length) {
        const date = dates(content).find(possibleDate);
        if (date && /^[\s:]*$/.test(content.slice(0, date.index))) mentions.push({ item: mentions.at(-1)!.item, date, source });
      }
      for (const [index, marker] of markers.entries()) {
        const previousMarker = markers[index - 1];
        const rawBefore = content.slice(previousMarker ? previousMarker.index! + previousMarker[0].length : 0, marker.index);
        const previousDate = dates(rawBefore).at(-1);
        const before = previousDate ? rawBefore.slice(previousDate.index + previousDate.text.length) : rawBefore;
        const after = content.slice(marker.index! + marker[0].length, markers[index + 1]?.index);
        const candidates = dates(after).filter(possibleDate);
        const beforeFirstDate = candidates.length ? after.slice(0, candidates[0].index) : "";
        const cueSource = /^\s*\(([^()]{1,48})\)/.exec(beforeFirstDate)?.[1];
        const afterItem = /\b(?:for|of)\s+([^,:]+)/i.exec(beforeFirstDate)?.[1];
        const verbItem = /^(submit|file|pay|register|apply|respond)(?:\s+(.*?))?\s+by$/i.exec(marker[0]);
        const closing = /^(applications?|registration|submissions?)\s+closes?$/i.exec(marker[0])?.[1];
        const item = deadlineItem(afterItem ?? verbItem?.[2] ?? closing ?? before.replace(/^[,.:\s]+/, ""))
          || (verbItem?.[1].toLowerCase() === "pay" ? "payment" : "");
        for (const date of candidates) {
          const tail = after.slice(date.index + date.text.length);
          const inlineSource = /^\s*\(([^()]{1,48})\)/.exec(tail)?.[1] ?? /^\s+(?:per|according to)\s+([^,.;/]{1,48})/i.exec(tail)?.[1];
          mentions.push({ item, date, source: (inlineSource ?? cueSource)?.trim() ?? source });
        }
        if (!candidates.length && previousDate && possibleDate(previousDate) && /^\s*(?:is|was|will be)?\s*(?:the)?\s*$/i.test(before)) {
          mentions.push({ item, date: previousDate, source });
        }
      }
    }
  }

  const explicit = new Set(mentions.map(({ item }) => item).filter(Boolean));
  const groups = new Map<string, (CalendarDate & { sources: Set<string> })[]>();
  for (const { item, date, source } of mentions) {
    const key = item || (explicit.size === 1 ? [...explicit][0] : "");
    const entries = groups.get(key) ?? [];
    const same = entries.find(known => known.month === date.month && known.day === date.day &&
      (known.year === date.year || known.year === undefined || date.year === undefined));
    if (same) {
      if (same.year === undefined && date.year !== undefined) Object.assign(same, { year: date.year, text: date.text });
      if (source) same.sources.add(source);
    } else entries.push({ ...date, sources: new Set(source ? [source] : []) });
    groups.set(key, entries);
  }
  return [...groups.values()].filter(entries => entries.length > 1).map(entries => "conflicting deadlines: " + entries.map(date =>
    date.sources.size ? `${date.text} (${[...date.sources].join(", ")})` : date.text).join(" / "));
}
