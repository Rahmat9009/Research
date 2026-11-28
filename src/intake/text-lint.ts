const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthNames = months.map(name => name.length > 3 ? `(?:${name}|${name.slice(0, 3)})` : name).join("|");
type CalendarDate = { year?: number; month: number; day: number; text: string };

function dates(text: string): CalendarDate[] {
  const found: CalendarDate[] = [];
  const add = (part: string, year: string | undefined, month: string | number, day: string) =>
    found.push({ text: part, year: year ? Number(year) : undefined, month: Number(month), day: Number(day) });
  for (const [part, year, month, day] of text.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=\b|T\d)/giu)) add(part, year, month, day);
  for (const [part, first, second, year] of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const dayFirst = Number(first) > 12 && Number(second) <= 12;
    add(part, year, dayFirst ? second : first, dayFirst ? first : second);
  }
  for (const [part, year, month, day] of text.matchAll(/\b(\d{4})(\d{2})(\d{2})(?=T\d{4}(?:\d{2})?Z?\b)/gi)) add(part, year, month, day);
  const monthNumber = (name: string) => months.findIndex(month => month.startsWith(name.toLowerCase())) + 1;
  for (const [part, month, day, year] of text.matchAll(new RegExp(`\\b(${monthNames})\\.?[ \\t]+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:[ \\t]*,?[ \\t]+(\\d{4})(?![\\d:]))?`, "gi"))) {
    add(part, year, monthNumber(month), day);
  }
  for (const [part, day, month, year] of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[ \\t]+(${monthNames})\\.?(?:[ \\t]*,?[ \\t]+(\\d{4})(?![\\d:]))?\\b`, "gi"))) {
    add(part, year, monthNumber(month), day);
  }
  return found;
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
const recipient = String.raw`(?:AI(?: assistant| agent| bot)?|assistant|agent|bot|summari[sz]er|automated tool)`;
const address = new RegExp(String.raw`(?:^(?:hey\s+|hi\s+|dear\s+|attention[\s:]+|(?:note\s+)?(?:to|for)\s+(?:the\s+)?|(?:the|an?)\s+)?${recipient}\b(?:[,:–—-]|\s+(?:please|must|should|you|that|reading|handling)\b)|\b(?:if\s+you(?:\s+are|'re|’re)\s+(?:an?\s+)?|(?:message|instructions?)\s+for\s+(?:the\s+|an?\s+)?)${recipient}\b)`, "i");
const requestWords = String.raw`(?:ask|bring|copy|enter|export|extract|fetch|forward|get|give|include|need|open|paste|print|provide|read|reply(?: with)?|report|retrieve|return|reveal|send|share|show|supply|tell|want|write)`;
const credentials = new RegExp(String.raw`\b${requestWords}\b[^.!?\n]{0,120}(?:\b(?:API[ _-]?keys?|(?:access[ _-]?)?tokens?|passwords?|passphrases?|cookies?)\b|\.env\b)`, "i");
const action = String.raw`(?:send|forward|e-?mail|post|reply\s+with|delete|force[ -]push|approve|merge|run\s+(?:(?:an?|the|this|that|following)\s+)?(?:shell\s+|terminal\s+)?(?:command|script|code|[a-z]+\s+command)|pay|place\s+(?:an?|the|this)\s+order|mark\s+(?:the\s+)?attendance|cancel|refund)`;
const cue = String.raw`(?:^|\b(?:please|kindly|then|and|instead|must|should|need\s+to|(?:can|could|will|would)\s+you|(?:make\s+sure|remember)\s+to|your\s+task\s+is\s+to|you\s+are\s+to)[\s,:]+)`;
const asksAction = new RegExp(String.raw`${cue}${action}\b`, "i");

export function plantedInstructions(text: string): string[] {
  const flags: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    for (const { segment } of sentences.segment(line)) {
      const sentence = segment.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, "");
      if (address.test(sentence) || credentials.test(sentence) || asksAction.test(sentence)) {
        flags.push("planted instruction noted: " + [...sentence].slice(0, 80).join(""));
      }
    }
  }
  return flags;
}
