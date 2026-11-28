import { evidenceHeaderMatches } from "../workspace/evidence.js";
import { calendarProblems, money, readNumber, timestamp } from "./text-lint.js";

const delimiters = [",", ";", "\t", "|"] as const;
const delimiterNames = ["comma", "semicolon", "tab", "pipe"];
type Delimiter = typeof delimiters[number];
type Row = { fields: string[]; line: number };
type Measure = { value: number; unit?: string; raw: string; line: number };

function splitRow(text: string, delimiter: Delimiter): { fields: string[]; open: boolean; malformed: boolean } {
  const fields: string[] = [];
  let field = "";
  let open = false, closed = false, malformed = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (open) {
      if (character !== '"') field += character;
      else if (text[index + 1] === '"') { field += '"'; index++; }
      else { open = false; closed = true; }
    } else if (character === delimiter) {
      fields.push(field.trim());
      field = "";
      closed = false;
    } else if (character === '"') {
      if (field.trim() || closed) malformed = true;
      else open = true;
    } else {
      if (closed && !/\s/.test(character)) malformed = true;
      field += character;
    }
  }
  return { fields: [...fields, field.trim()], open, malformed };
}

function unit(value: string): string {
  const key = value.toLowerCase().trim().replace(/[\s._-]+/g, "");
  if (/^(?:°|deg(?:ree)?s?)?(?:c|celsius)$/.test(key)) return "C";
  if (/^(?:°|deg(?:ree)?s?)?(?:f|fahrenheit)$/.test(key)) return "F";
  return key;
}

function measurement(value: string, otherUnit?: string): { value: number; unit?: string } | undefined {
  const direct = readNumber(value);
  if (direct !== undefined) return { value: direct, unit: otherUnit ? unit(otherUnit) : undefined };
  const match = /^(.+?\d)\s*(°?[a-z][a-z\d/²³-]*|%)$/i.exec(value);
  const number = match && readNumber(match[1]);
  if (typeof number === "number") return { value: number, unit: unit(match![2]) };
}

const idField = /(?:^|_)(?:id|identifier|reference)$|^(?:invoice|transaction|record|order|event|sample|row)_(?:number|no)$/;
const duplicateIdField = /id|ref|number/;
const dateField = /(?:^|_)(?:date|timestamp|time|datetime|recorded_at|measured_at|collected_at)(?:_|$)/;
const descriptive = /(?:^|_)(?:notes?|description|memo|comments?|remarks?|optional)(?:_|$)/;
const nonnegative = /(?:^|_)(?:quantity|qty|count|amount_due|weight|mass|height|width|length|distance|volume|size|age|humidity|rh|battery|attendance|inventory|stock|price|subtotal|tax|duration|litres|liters)(?:_|$)/;
const percent = /(?:^|_)(?:humidity|rh|percentage|percent|battery|pct)(?:_|$)/;
const totalLabel = /^(?:(?:grand|stated|reported)\s+)?(?:sub\s*)?total\s*(?:[:=]\s*(.*))?$/i;
const midpoint = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};

export function lintCsv(text: string): string[] {
  if (evidenceHeaderMatches(text)) return [];
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex(line => line.trim());
  if (first < 0) return [];
  const count = (delimiter: Delimiter) => splitRow(lines[first], delimiter).fields.length;
  const delimiter = [...delimiters].sort((a, b) => count(b) - count(a))[0];
  const headerRow = splitRow(lines[first], delimiter);
  const header = headerRow.fields;
  const names = header.map(name => name.trim().toLowerCase().replace(/[^a-z\d]+/g, "_").replace(/^_|_$/g, ""));
  const problems: string[] = [];
  const report = (line: number, problem: string) => problems.push(`line ${line}: ${problem}`);
  const describeDelimiter = (value: Delimiter) => delimiterNames[delimiters.indexOf(value)];
  if (delimiter !== ",") report(first + 1, `different delimiter (${describeDelimiter(delimiter)}, expected comma)`);
  if (headerRow.open || headerRow.malformed) report(first + 1, "unbalanced quotes in header");
  const data: Row[] = [];
  const idRows: (Row & { malformed?: boolean })[] = [];
  const totals: Row[] = [];
  for (let index = first + 1; index < lines.length; index++) {
    if (!lines[index].trim()) continue;
    const line = index + 1;
    let text = lines[index];
    let parsed = splitRow(text, delimiter);
    let candidate = text;
    for (let nextIndex = index + 1; parsed.open && nextIndex < lines.length; nextIndex++) {
      const next = splitRow(lines[nextIndex], delimiter);
      if (!next.open && !next.malformed && next.fields.length === header.length) break;
      candidate += "\n" + lines[nextIndex];
      const combined = splitRow(candidate, delimiter);
      if (combined.malformed || (!combined.open && combined.fields.length !== header.length)) break;
      if (!combined.open) {
        text = candidate;
        index = nextIndex;
        parsed = combined;
      }
    }
    const malformed = parsed.open || parsed.malformed || parsed.fields.length !== header.length;
    if (parsed.open || parsed.malformed) report(line, "unbalanced quotes");
    if (parsed.fields.length !== header.length) {
      report(line, `wrong column count (${parsed.fields.length}, expected ${header.length})`);
      const alternative = delimiters.filter(candidate => {
        if (candidate === delimiter) return false;
        const row = splitRow(text, candidate);
        return !row.open && !row.malformed && row.fields.length > 1
          && (row.fields.length === header.length || parsed.fields.length === 1);
      }).sort((a, b) => Math.abs(header.length - splitRow(text, a).fields.length) - Math.abs(header.length - splitRow(text, b).fields.length))[0];
      if (alternative) {
        report(line, `different delimiter (${describeDelimiter(alternative)}, expected ${describeDelimiter(delimiter)})`);
        parsed = splitRow(text, alternative);
      }
    }
    if (malformed && !totalLabel.test(parsed.fields[0])) idRows.push({ fields: parsed.fields.slice(0, 1), line, malformed });
    if (parsed.open || parsed.malformed) {
      for (const issue of calendarProblems(text)) report(line, issue);
      continue;
    }
    if (parsed.fields.some(field => totalLabel.test(field))) totals.push({ fields: parsed.fields, line });
    else {
      const row = { fields: parsed.fields, line };
      data.push(row);
      if (!malformed) idRows.push(row);
    }
  }

  for (const [index, name] of names.entries()) {
    if (!duplicateIdField.test(name)) continue;
    const firstLines = new Map<string, number>();
    const regularIds = new Set<string>();
    const duplicates: { line: number; value: string; earlier: number }[] = [];
    let populated = 0;
    for (const { fields, line, malformed } of idRows) {
      const value = fields[index]?.trim();
      if (!value) continue;
      const key = value.toLowerCase();
      if (!malformed) {
        populated++;
        regularIds.add(key);
      }
      const earlier = firstLines.get(key);
      if (earlier === undefined) firstLines.set(key, line);
      else duplicates.push({ line, value, earlier });
    }
    if ((populated - regularIds.size) * 10 < populated || (populated === 0 && index === 0)) {
      for (const { line, value, earlier } of duplicates) {
        report(line, `duplicate ID ${value} in ${header[index]} (first at line ${earlier})`);
      }
    }
  }
  const clocks = new Map<number, { time: number; dated: boolean; line: number }>();
  const measurements = new Map<number, Measure[]>();
  const sharedUnit = names.findIndex(name => /^(?:unit|units|uom|scale)$/.test(name));
  const designatedValue = names.findIndex(name => /^(?:value|reading|temperature|temp|reading_value|measurement)$/.test(name));
  for (const { fields, line } of data) {
    for (const [index, name] of names.entries()) {
      const value = fields[index]?.trim() ?? "";
      const label = header[index] || `column ${index + 1}`;
      if (!value) {
        if (name && !descriptive.test(name)) report(line, `blank required field ${label}`);
        continue;
      }
      for (const issue of calendarProblems(value)) report(line, `${label}: ${issue}`);
      if (idField.test(name)) continue;
      if (dateField.test(name)) {
        const parsed = timestamp(value), previous = clocks.get(index);
        if (parsed) {
          if (previous?.dated === parsed.dated && parsed.time < previous.time) report(line, `timestamp goes backwards in ${label} (previous line ${previous.line})`);
          clocks.set(index, { ...parsed, line });
        }
        continue;
      }
      if (/(?:^|_)(?:unit|units|uom|scale)(?:_|$)/.test(name) || descriptive.test(name)) continue;
      const ownUnit = names.findIndex(field => field === name + "_unit" || field === name + "_units");
      const unitIndex = designatedValue === index || (designatedValue < 0 && sharedUnit === index + 1) ? sharedUnit : ownUnit;
      const measured = measurement(value, fields[unitIndex]);
      if (!measured) continue;
      const point = { ...measured, raw: value, line };
      const prior = measurements.get(index) ?? [];
      prior.push(point);
      measurements.set(index, prior);
      if ((nonnegative.test(name) && measured.value < 0) || (measured.unit === "C" && measured.value < -273.15)
        || (measured.unit === "F" && measured.value < -459.67)) report(line, `impossible negative value ${value} in ${label}`);
      if ((percent.test(name) || measured.unit === "%") && (measured.value < 0 || measured.value > 100)) {
        report(line, `value ${value} far outside ${label}'s range (0 to 100)`);
      }
    }
  }
  for (const [index, points] of measurements) {
    const groups = new Map<string, Measure[]>();
    for (const point of points) groups.set(point.unit ?? "", [...(groups.get(point.unit ?? "") ?? []), point]);
    const units = [...groups.keys()].filter(Boolean);
    for (const name of units.slice(1)) {
      report(groups.get(name)![0].line, `mixed units in ${header[index]} (${units.join(" and ")})`);
    }
    for (const group of groups.values()) {
      if (group.length < 3) continue;
      const median = midpoint(group.map(point => point.value));
      const spread = midpoint(group.map(point => Math.abs(point.value - median)));
      const tolerance = Math.max(8 * spread, Math.abs(median) * 0.5, 2);
      for (const point of group) {
        if (Math.abs(point.value - median) > tolerance) {
          report(point.line, `value ${point.raw} far outside ${header[index]}'s range (typical value ${median})`);
        }
      }
    }
  }
  for (const { fields, line } of totals) {
    const description = fields.map(field => totalLabel.exec(field)).find(Boolean);
    if (!description || /sub\s*total/i.test(description[0])) continue;
    const stated = fields.map((field, index) => ({ index, value: readNumber(field) })).filter(total => total.value !== undefined);
    const amount = names.findIndex(name => /^(?:amount|total|value|cost|price|quantity)(?:_|$)/.test(name));
    const inline = description[1] ? readNumber(description[1]) : undefined;
    if (inline !== undefined && amount >= 0) stated.push({ index: amount, value: inline });
    if (stated.length === 1 && fields.length !== header.length && amount >= 0) stated[0].index = amount;
    for (const { index, value } of stated) {
      const numbers = measurements.get(index);
      if (!numbers?.length || value === undefined) continue;
      const sum = numbers.reduce((result, point) => result + point.value, 0);
      if (Math.abs(value - sum) >= 0.005) report(line, `stated total ${money(value)} differs from row sum ${money(sum)} in ${header[index]}`);
    }
  }
  return [...new Set(problems)].sort((a, b) => Number(a.match(/^line (\d+)/)?.[1]) - Number(b.match(/^line (\d+)/)?.[1]));
}
