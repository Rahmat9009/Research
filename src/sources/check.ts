import { discoverNotices } from "./crossref.js";
import { fetchNoticeText } from "./notices.js";

const originalDois = [
  "10.1038/s43247-024-01808-7",
  "10.1371/journal.pone.0340539",
  "10.1038/s41586-024-07219-0",
];

function printRow(...fields: (string | number)[]): void {
  console.log(fields.map((field) => String(field).replace(/[\u0000-\u001f\u007f-\u009f|]/g, " ")).join(" | "));
}

const pairs = new Map<string, { originalDoi: string; noticeDoi: string }>();
printRow("original DOI", "notice DOI", "type", "sources", "date");
for (const originalDoi of originalDois) {
  const discovery = await discoverNotices(originalDoi);
  for (const notice of discovery.notices) {
    printRow(originalDoi, notice.doi, notice.type, notice.sources.join(", "), notice.date ?? "");
    const key = JSON.stringify([originalDoi, notice.doi.toLowerCase()]);
    pairs.set(key, { originalDoi, noticeDoi: notice.doi });
  }
  if (discovery.status === "unresolved") {
    printRow(originalDoi, "unresolved: " + discovery.reason);
    process.exitCode = 1;
  } else {
    printRow(originalDoi, discovery.status);
  }
}

console.log();
printRow("notice DOI", "source used", "characters", "verification", "label");
for (const { originalDoi, noticeDoi } of pairs.values()) {
  const result = await fetchNoticeText(noticeDoi, originalDoi);
  if (result.status === "text found") {
    printRow(noticeDoi, result.source, [...result.text].length, result.verification, result.label);
  } else {
    printRow(noticeDoi, "none", 0, "n/a", "-");
  }
  for (const { source, outcome } of result.attempts) {
    printRow("  attempt: " + source + " -> " + outcome);
  }
  if (result.status === "unresolved") {
    printRow(noticeDoi, "unresolved: " + result.reason);
    process.exitCode = 1;
  } else {
    printRow(noticeDoi, result.status);
  }
}
