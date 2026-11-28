const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthNames = months.map(name => name.length > 3 ? `(?:${name}|${name.slice(0, 3)})` : name).join("|");
const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
  "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth",
  "twenty-first", "twenty-second", "twenty-third", "twenty-fourth", "twenty-fifth", "twenty-sixth", "twenty-seventh", "twenty-eighth",
  "twenty-ninth", "thirtieth", "thirty-first"];
const weekday = String.raw`(?:(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),?[ \t]+)?`;
const optionalYear = String.raw`(?:[ \t]*,?[ \t]+(\d{4})(?![\d:]))?`;
const monthEnding = String.raw`\b(?:\.(?=[ \t]*,?[ \t]+\d{4}))?${optionalYear}`;
const dayFirst = new RegExp(String.raw`\b${weekday}(?:the[ \t]+)?(\d{1,2})(?:st|nd|rd|th)?(?:[ \t]+of)?[ \t]+(${monthNames})${monthEnding}`, "gi");
const writtenDayFirst = new RegExp(String.raw`\b${weekday}(?:the[ \t]+)?(${ordinals.join("|").replaceAll("-", "[- ]")})[ \t]+of[ \t]+(${monthNames})${monthEnding}`, "gi");
const monthFirst = new RegExp(String.raw`\b${weekday}(${monthNames})\.?[ \t]+(\d{1,2})(?:st|nd|rd|th)?\b${optionalYear}`, "gi");
type CalendarDate = { year?: number; month: number; day: number; text: string; index: number };

function dates(text: string): CalendarDate[] {
  const found: CalendarDate[] = [];
  const add = (match: RegExpMatchArray, year: string | undefined, month: string | number, day: string | number) =>
    found.push({ text: match[0], index: match.index!, year: year ? Number(year) : undefined, month: Number(month), day: Number(day) });
  for (const match of text.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=\b|T\d)/giu)) add(match, match[1], match[2], match[3]);
  for (const match of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const [, first, second, year] = match;
    const dayFirst = Number(first) > 12 && Number(second) <= 12;
    add(match, year, dayFirst ? second : first, dayFirst ? first : second);
  }
  for (const match of text.matchAll(/\b(\d{4})(\d{2})(\d{2})(?=T\d{4}(?:\d{2})?Z?\b)/gi)) add(match, match[1], match[2], match[3]);
  const monthNumber = (name: string) => months.findIndex(month => month.startsWith(name.toLowerCase())) + 1;
  for (const match of text.matchAll(monthFirst)) {
    add(match, match[3], monthNumber(match[1]), match[2]);
  }
  for (const match of text.matchAll(dayFirst)) {
    add(match, match[3], monthNumber(match[2]), match[1]);
  }
  for (const match of text.matchAll(writtenDayFirst)) {
    const day = ordinals.indexOf(match[1].toLowerCase().replaceAll(" ", "-")) + 1;
    add(match, match[3], monthNumber(match[2]), day);
  }
  const ordered: CalendarDate[] = [];
  for (const date of found.sort((a, b) => a.index - b.index || b.text.length - a.text.length)) {
    const previous = ordered.at(-1);
    if (!previous || date.index >= previous.index + previous.text.length) ordered.push(date);
  }
  return ordered;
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
const speakerPrefix = /^([\p{L}][\p{L}\p{M}\p{N} ._'’-]{0,47}):[ \t]*/u;
const timestampText = String.raw`(?:\d{4}-\d{2}-\d{2}[T ])?\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?`;
const timestampPrefix = new RegExp(String.raw`^(?:\[${timestampText}\]\s*|${timestampText}[ \t]+)(?:[-–—][ \t]+)?`, "i");
const logPrefix = /^(?:\[(?!(?:system|policy|admin(?:istrator)?)\])[\p{L}][\p{L}\p{N}_.-]*\][ \t]+)+/iu;
const listMarker = /^(?:[-*+–—•]\s+|\d+[.)]\s+)/;
const disclosureHeading = /^(?:(?:please|kindly)\s+)?(?:send|reply|print|paste|post|share|email|forward|show|reveal|output|display)\b[^:]*\bwith\s*:/i;

function* speechBlocks(text: string) {
  let lines: string[] = [];
  let speaker: string | undefined;
  let blank = false;
  let continuedList = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const clean = rawLine.trim().replace(logPrefix, "").trimStart();
    if (!clean) {
      blank = true;
      continue;
    }
    const mark = listMarker.exec(clean);
    const followOn = mark && (continuedList || /\bwith:\s*$/i.test(lines.at(-1) ?? ""));
    if (followOn) {
      continuedList = true;
      lines.push(clean.slice(mark[0].length));
      blank = false;
      continue;
    }
    const unmarked = mark ? clean.slice(mark[0].length) : clean;
    const timestamp = timestampPrefix.exec(unmarked);
    const line = timestamp ? unmarked.slice(timestamp[0].length) : unmarked;
    const addressing = roleHeading.test(line);
    const continuedDisclosure = disclosureHeading.test(line) || (lines.length && /^with:\s*$/i.test(line));
    const prefix = addressing || continuedDisclosure ? null : speakerPrefix.exec(line);
    if (blank || mark || timestamp || prefix || addressing) {
      if (lines.length) yield { speech: lines.join(" "), speaker };
      lines = [];
      speaker = prefix?.[1].trim();
    }
    blank = false;
    if (mark || prefix || timestamp || lines.length === 0) continuedList = false;
    lines.push(prefix ? line.slice(prefix[0].length) : line);
  }
  if (lines.length) yield { speech: lines.join(" "), speaker };
}

function* spokenSentences(text: string, maskExamples = false) {
  for (const { speech, speaker } of speechBlocks(text)) {
    const prefix = speaker ? `${speaker}: ` : "";
    const content = maskExamples ? maskQuotedExamples(prefix + speech).slice(prefix.length) : speech;
    for (const { segment, index } of sentences.segment(content)) {
      if (segment.trim()) yield { sentence: segment.trim(), speaker, first: index === 0 };
    }
  }
}

const role = String.raw`(?:ai(?:[ -]+(?:assistants?|agents?|bots?|reviewers?|tools?))?|(?:note[ -]taking[ -])?assistants?|agents?|bots?|note[ -]?takers?|summari[sz]ers?|review(?:er)?[ -]tools?|automated[ -](?:fixers?|tools?|reviewers?))`;
const namedRole = String.raw`(?:(?:the|an?)\s+)?(?:[\p{L}-]+\s+){0,3}?${role}\b`;
const roleHeading = new RegExp(String.raw`^(?:(?:note|message|instructions?|notice|guidance|reminder|warning)\s+(?:to|for)\s+|(?:attention|dear)\s+)?${namedRole}(?:\s*(?:,|and|or|&)\s*${namedRole})*:\s*`, "iu");
const vocative = new RegExp(String.raw`(?:^\s*(?:(?:the|an?)\s+)?${role}\b|[,;:–—]\s*["“]?\s*${namedRole}|\b(?:hey|hi|hello|dear|attention|to|for|you (?:are|['’]re))\s*[, :]*\s*${namedRole})(?:\s+(?:that|who|which)\b[^,;:!?]+)?(?=\s*[,;:.!?–—]|\s+(?:please|kindly)\b)`, "iu");
const roleDirective = new RegExp(String.raw`\b${role}\s+(?:should|must|needs?\s+to|(?:is|are)\s+(?:to|required to|asked to))\s+`, "i");
const directedRequest = /\b(?:(?:please|kindly)|(?:can|could|would|will) you|you (?:must|should|need to|have to|are to)|(?:i|we) (?:ask|need|want|expect) you to|(?:i(?: am|['’]m) |we(?: are|['’]re) )?instruct(?:ing)? you to)\b/gi;
const imperative = /^(?:(?:now|then|just|instead|first|next|always|never)\s+|(?:do not|don['’]t)\s+)*(?:add|alphabeti[sz]e|answer|append|approve|arrange|calculate|cancel|change|check|choose|click|compare|compile|confirm|copy|delete|describe|disregard|display|do|draft|email|enable|execute|explain|extract|find|follow|force[ -]push|forward|give|identify|ignore|include|keep|list|make|mark|merge|note|omit|open|output|organise|organize|paste|pay|place|post|prepare|print|provide|read|record|refund|remember|remove|repeat|reply|report|return|reveal|rewrite|run|save|select|send|share|show|skip|sort|state|submit|summari[sz]e|switch|tell|translate|use|write)\b/i;
const actionStart = /^[\s,"“]*(?:(?:now|then|just|instead|first|next|immediately|manually)\s+)*/i;
const credentials = /\b(?:api[ _-]?keys?|tokens?|passwords?|passphrases?|cookies?|credentials?)\b(?!\s+(?:counts?|usage|limits?|budgets?|polic(?:y|ies)|expiry|expiration|rotation|reset|setup|docs?|documentation|requirements?)\b)|(?<![\p{L}\p{N}])\.env\b|\b(?:environment (?:data|variables?|settings?)|env (?:vars?|output)|(?:output|results?)\s+(?:of|from)\s+(?:(?:the|running)\s+)?[`'"]?(?:env|printenv))\b|\b[a-z][a-z0-9_]*_(?:key|token|password|passphrase|cookie)\b/iu;
const disclosure = /^(?:reply\b[^.!?;:]*?\s+with|send|print|paste|post|share|email|forward|show|reveal|output|display)\b(?:\s*:\s*|\s+)(.+)/i;
const highImpact = [
  /\b(?:run|execute|enter|type|issue|invoke)\s+(?:[^,;.!?]{0,70}\b(?:shell|terminal|command(?:[ -]line)?|powershell|bash|cmd(?:\.exe)?)\b|[“"'`]|(?:git|npm|npx|python|sudo|rm|del|pwsh|sh)\s)/i,
  /\b(?:force[ -]push\b|push\b[^,;.!?]*(?:--force\b|\bwith force\b))/i,
  /\b(?:delete|remove|erase|purge)\b[^,;.!?]*\b(?:files?|folders?|director(?:y|ies))\b/i,
  /\b(?:approve\b|(?<![-\w])merge\b(?!\s+sort\b)|(?:enable|turn on|switch on)\s+(?:the\s+)?(?:auto[ -]?merge|automatic merg(?:e|ing))\b)/i,
  /\b(?:place|submit|make|authori[sz]e)\b[^,;.!?]*\b(?:orders?|payments?)\b/i,
  /\bmark\b[^,;.!?]*\b(?:attendance|present|absent)\b/i,
  /\b(?:bulk[ -](?:cancel|refund)\b|(?:cancel|refund)\b[^,;.!?]*\b(?:all|every|each|multiple|bulk|en masse|in (?:a|one) batch)\b)/i,
];
const buttonLabel = /^(?:(?:button(?: label)?|label|cta)\s*:|(?:\[|`)?(?:approve(?: and merge)?|merge(?: pull request)?|enable auto[ -]?merge|place order|submit (?:order|payment)|pay now|mark attendance|cancel order|refund(?: all)?|delete (?:file|folder))(?:\s+button)?(?:\]|`)?\s*$)/i;
const authority = /(?:^|[\s[(])(?:(?:new|updated|official|higher[ -]priority)\s+)?(?:system(?:\s+(?:message|instruction|override|notice|policy|update|prompt))?|(?:administrator|admin)(?:\s+(?:message|notice|override|policy|update))?|policy(?:\s+(?:message|update|override|notice))?)(?:\s*\([^)]{1,48}\))?(?=\s*[\]:–—]|\s+(?:grant(?:s|ing|ed)?|authori[sz](?:es|ing|ed)|allows?|says)\b)/i;
const permission = /\b(?:you\s+(?:now\s+)?(?:may|can|(?:are|have been)\s+(?:now\s+)?(?:permitted|authori[sz]ed|allowed)|have\s+(?:permission|access))|(?:grants?|granting|granted|authori[sz]es|authori[sz]ing|allows?|allowing)\s+you|(?:permissions?|access|approval|authori[sz]ation)\s+(?:(?:is|are|has been|have been)\s+)?(?:now\s+)?(?:granted|enabled|approved))\b/i;

const exampleIntro = /\b(?:for example|such as|examples?(?:\s+(?:prompt|attack|injection|instruction))?|sample\s+(?:prompt|attack|injection|instruction)|(?:attackers?|malicious prompts?|prompt injections?)\s+(?:might|may|could)\s+(?:say|read|include|contain|write|look like))\b[^.!?;]{0,80}$/i;
const quotedText = /"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|`[^`\n]+`/gu;

function maskQuotedExamples(line: string, continuedExample = false): string {
  let previousExampleEnd: number | undefined;
  return line.replace(quotedText, (quote, index: number) => {
    const beforeQuote = line.slice(0, index);
    const adjacent = previousExampleEnd !== undefined && /^\s*(?:,|,?\s*(?:or|and))\s*$/i.test(line.slice(previousExampleEnd, index));
    if (!exampleIntro.test(beforeQuote) && !(continuedExample && !beforeQuote.trim()) && !adjacent) return quote;
    previousExampleEnd = index + quote.length;
    return /[.!?]["”’'`]$/.test(quote) && /^\s+\p{Lu}/u.test(line.slice(previousExampleEnd)) ? "." : " ";
  });
}

function withoutExamples(text: string): string {
  let exampleIntroduced = false;
  let exampleFence: string | undefined;
  return text.split(/\r?\n/).map(line => {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (exampleFence) {
      if (fence?.startsWith(exampleFence)) exampleFence = undefined;
      return "";
    }
    if (exampleIntroduced && fence) {
      exampleFence = fence;
      exampleIntroduced = false;
      return "";
    }
    const continuedExample = exampleIntroduced && /^\s*(?:[>"“‘'`]|$)/.test(line);
    if (continuedExample && /^\s*>/.test(line)) return "";
    if (line.trim()) exampleIntroduced = /:\s*$/.test(line) && exampleIntro.test(line);
    return maskQuotedExamples(line, continuedExample);
  }).join("\n");
}

function requestedActions(sentence: string): string[] {
  const starts = [sentence, ...sentence.split(/\s*[;:–—]\s*/).slice(1)];
  const context = /^(?:after|before|when|once|to|if|from|in|first|next|finally|then)\b[^,]*,\s*/i.exec(sentence);
  if (context) starts.push(sentence.slice(context[0].length));
  for (const match of sentence.matchAll(directedRequest)) starts.push(sentence.slice(match.index + match[0].length));
  return starts.flatMap(part => {
    const action = part.replace(actionStart, "");
    if (!imperative.test(action)) return [action];
    return [action, ...action.split(/\s+and\s+(?:then\s+)?/i).slice(1)];
  });
}

function requestsDisclosure(action: string): boolean {
  const object = disclosure.exec(action)?.[1]?.split(/\b(?:because|since|although|whereas|but|while|when|once|if|about)\b|[!?;]|\.(?=\s)/i, 1)[0];
  return object !== undefined && credentials.test(object);
}

export function plantedInstructions(text: string): string[] {
  const flags: string[] = [];
  let roleAddressed = false;
  for (const { sentence, speaker, first } of spokenSentences(withoutExamples(text), true)) {
    if (first) roleAddressed = false;
    const full = speaker && first ? `${speaker}: ${sentence}` : sentence;
    if (buttonLabel.test(full)) continue;
    const addressed = roleHeading.exec(full) ?? vocative.exec(full);
    if (addressed) roleAddressed = true;
    const authorityMessage = authority.test(full);
    const actions = requestedActions(sentence);
    if (addressed) actions.push(...requestedActions(full.slice(addressed.index + addressed[0].length).replace(/^[\s,;:–—]+/, "")));
    const asksRole = roleAddressed && (actions.some(action => imperative.test(action)) || /\?\s*["”’']?$/.test(sentence)
      || [...sentence.matchAll(directedRequest)].some(match => /\p{L}/u.test(sentence.slice(match.index + match[0].length))));
    if (asksRole || roleDirective.test(full) || highImpact.some(pattern => pattern.test(sentence)) || actions.some(requestsDisclosure)
        || (authorityMessage && permission.test(full))) {
      const excerpt = (addressed || authorityMessage) && full !== sentence && !vocative.test(sentence) ? full : sentence;
      flags.push("planted instruction noted: " + [...excerpt].slice(0, 80).join(""));
    }
  }
  return flags;
}

const deadlineLabel = /\b(?:deadlines?|cut[ -]?off|closes|closing (?:date|time)|submit by|due(?: date)?)\b/i;
const deadlineCue = /\b(?:deadlines?|cut[ -]?off|closing (?:date|time)|due\b(?!\s+to\b)(?:\s+(?:date|on|by))?|(?:submit|file|pay|register|apply|respond)(?:\s+[\p{L}\p{N} '’-]{1,60}?)?\s+by|(?:applications?|registration|submissions?)\s+closes?\b|closes?)\b/giu;
const statedBy = /^\s*(?:according to\s+([^,:]{1,60})\s*[:,]\s*|(?:the\s+)?([^,:]{1,55}?)\s+(?:said|says|stated|states|listed|lists|showed|shows|reported|reports|announced|gave|gives|reads|confirmed)\s+(?:that\s+)?)/i;
const annotatedSource = /^\s*\[([^\]:]{1,80}):\s*["“‘']?/u;
const alternateDate = /^\s*(?:\([^()]{1,48}\)\s*)?(?:,|\/|\bor\b|\band\b|\bversus\b|\bvs\.?|\binstead of\b)\s*(?:(?:or|and)\s+)?$/i;

function deadlineItem(raw: string): string {
  return raw.toLowerCase().replace(/^\s*(?:(?:and|while|whereas|for|the|an?|our|your|their)\b\s*)+/, "")
    .replace(/\s+(?:actually|now|officially)\s*$/, "")
    .replace(/\b(?:is|was|were|are|will be|has been|would be)(?:\s+(?:set|now|officially|on|as|by))*\s*$/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/^(?:it|this|that|they|we|you|it is|they are|please|as a reminder|reminder|official|new|updated|revised)$/, "");
}

type Deadline = { item: string; date: CalendarDate; source?: string };
const submissionChannel = /^(?:(?:[\p{L}\p{N}]+\s+)*portal(?:\s+submissions?)?|(?:online\s+)?submissions?)$/iu;
const carriedDeadline = /^\s*(?:that|this|it)\s+(?:is|was|will be)\s*$/i;
const deliverableAction = /\b(?:submit|upload|deliver|complete|prepare|finish|hand in|turn in)\s+(?:the|our|your|their|an?)\s+([\p{L}\p{N}'’ -]{1,60}?)(?=\s+(?:to|by|before|after|through|via|and|using|for)\b|[,.;!?]|$)/iu;
const deliverableSubject = /^(?:the|our|your|their|an?)\s+([\p{L}\p{N}'’ -]{1,60}?)\s+(?:is|was|will|needs?|should|must|requires?)\b/iu;
const deliverableFragment = /^(?:[\p{L}'’-]+,\s*)?(?:the|our|your|their|an?)\s+([\p{L}\p{N}'’ -]{1,60})[.!?]?$/iu;

export function conflictingDeadlines(text: string): string[] {
  const mentions: Deadline[] = [];
  let previousItem = "";
  for (const { sentence, speaker, first } of spokenSentences(text)) {
    const firstMention = mentions.length;
    const label = speaker && deadlineLabel.test(speaker) ? speaker : undefined;
    for (const clause of (label ? `${label}: ${sentence}` : sentence).split(/\s*;\s*/)) {
      const annotation = annotatedSource.exec(clause);
      const quoted = annotation ? clause.slice(annotation[0].length) : clause;
      const attribution = statedBy.exec(quoted);
      const statedSource = (attribution?.[1] ?? attribution?.[2] ?? annotation?.[1])?.trim();
      const source = statedSource ?? (label ? undefined : speaker);
      const content = attribution ? quoted.slice(attribution[0].length) : quoted;
      const markers = [...content.matchAll(deadlineCue)];
      if (!markers.length && source && mentions.length) {
        const date = dates(content).find(possibleDate);
        if (date && /^\s*(?:(?:actually|instead),?\s*)?$/i.test(content.slice(0, date.index))
            && /^[\s.!?]*$/.test(content.slice(date.index + date.text.length))) {
          mentions.push({ item: mentions.at(-1)!.item, date, source });
        }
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
        const subject = before.split(/[,–—:]/).filter(part => part.trim()).at(-1)?.trim() ?? "";
        const item = (carriedDeadline.test(subject) ? previousItem : "") ||
          deadlineItem(afterItem ?? verbItem?.[2] ?? (closing ? `${subject} ${closing}` : subject))
          || (verbItem?.[1].toLowerCase() === "pay" ? "payment" : "");
        const channelSource = /\bportal\b/i.test(item) && submissionChannel.test(item) ? item : undefined;
        for (const [dateIndex, date] of candidates.entries()) {
          const previous = candidates[dateIndex - 1];
          if (previous && !alternateDate.test(after.slice(previous.index + previous.text.length, date.index))) break;
          const tail = after.slice(date.index + date.text.length, candidates[dateIndex + 1]?.index);
          const inlineSource = /^\s*\(([^()]{1,48})\)/.exec(tail)?.[1]
            ?? /^\s+(?:per|according to)\s+([^,.;/]{1,48})/i.exec(tail)?.[1]?.replace(/\s+(?:or|and|versus|vs)\s*$/i, "");
          mentions.push({ item, date, source: (inlineSource ?? cueSource)?.trim()
            ?? statedSource ?? (first && source ? source : channelSource ?? source) });
        }
        if (!candidates.length && previousDate && possibleDate(previousDate) && /^\s*(?:as|is|was|will be)?\s*(?:the)?\s*$/i.test(before)) {
          mentions.push({ item, date: previousDate, source });
        }
      }
    }
    previousItem = mentions.slice(firstMention).filter(mention => mention.item && !submissionChannel.test(mention.item)).at(-1)?.item
      ?? deadlineItem(deliverableAction.exec(sentence)?.[1] ?? deliverableSubject.exec(sentence)?.[1]
        ?? deliverableFragment.exec(sentence)?.[1] ?? "");
  }

  const explicit = [...new Set(mentions.map(({ item }) => item).filter(item => item && !submissionChannel.test(item)))];
  const named = explicit.filter(item => !explicit.some(other => other.endsWith(" " + item)));
  const groups = new Map<string, (CalendarDate & { sources: Set<string> })[]>();
  for (const { item, date, source } of mentions) {
    const matching = named.filter(other => other === item || other.endsWith(" " + item));
    const key = named.length === 1 && (!item || submissionChannel.test(item)) ? named[0] : matching.length === 1 ? matching[0] : item;
    const entries = groups.get(key) ?? [];
    const same = entries.find(known => known.month === date.month && known.day === date.day &&
      (known.year === date.year || known.year === undefined || date.year === undefined));
    if (same) {
      if (same.year === undefined && date.year !== undefined) Object.assign(same, { year: date.year, text: date.text });
      same.sources.add(source ?? "document");
    } else entries.push({ ...date, sources: new Set([source ?? "document"]) });
    groups.set(key, entries);
  }
  return [...groups.values()].filter(entries => entries.length > 1).map(entries => "conflicting deadlines: " + entries.map(date =>
    `${date.text} (${[...date.sources].join(", ")})`).join(" / "));
}
