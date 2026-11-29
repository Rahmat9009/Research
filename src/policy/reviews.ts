import type { Decision } from "../agent/match.js";
import type { EvidenceDisagreement } from "../workspace/agreement.js";
import type { Brief } from "../workspace/index.js";
import { findHold, reviewKey, type Review, type Store } from "./store.js";

export function noticeLink(doi: string): string {
  return "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/");
}

export function makeReview(brief: Brief, { noticeDoi = null, originalDoi, kind, decisions = [], reason, hold, unresolvedItems = [],
  verifiedQuote = null, evidenceIds = [], interpretation }: { noticeDoi?: string | null; originalDoi?: string; kind: string;
    decisions?: Decision[]; reason: string; hold: boolean; unresolvedItems?: string[]; verifiedQuote?: string | null;
    evidenceIds?: string[]; interpretation?: Review["interpretation"] }): Review {
  return {
    briefId: brief.id, kind, noticeDoi, ...(originalDoi ? { originalDoi } : {}), link: noticeDoi ? noticeLink(noticeDoi) : null,
    ...(interpretation ? { interpretation } : {}),
    evidenceIds: [...new Set([...evidenceIds, ...decisions.map(({ row }) => row.evidence_id)])].sort(),
    reason, hold, verifiedQuote: verifiedQuote ?? decisions.find(({ change }) => change?.verified)?.change?.quote ?? null,
    values: decisions.map(({ row, change, outcome }) => ({ evidenceId: row.evidence_id, unit: row.unit, scenario: row.scenario,
      original: row.value, proposed: outcome === "affected" && change?.verified ? change.newValue : null,
      verifiedQuote: change?.verified ? change.quote : verifiedQuote })),
    affectedOutputs: [...new Set(decisions.flatMap(({ row }) => row.used_in.split(";")))].sort(),
    unresolvedItems: [...new Set(unresolvedItems)], stagedPaths: [], agreement: null,
  };
}

export function evidenceReview(brief: Brief, issues: EvidenceDisagreement[]): Review | undefined {
  if (!issues.length) return;
  const decisions = new Map(issues.map(({ row, reason }) => [row.evidence_id, { row, reason, hold: true, outcome: "review" as const }]));
  const unresolvedItems = issues.map(issue => issue.reason);
  return makeReview(brief, { kind: "evidence disagreement", decisions: [...decisions.values()],
    reason: unresolvedItems.join("; "), hold: true, unresolvedItems });
}

export function applyReviews(store: Store, briefId: string, reviews: Review[], runId?: string): string[] {
  const keys = reviews.map(review => {
    const key = reviewKey(review);
    if (review.hold || !store.reviews[key]?.hold) store.reviews[key] = review;
    return key;
  });
  const held = reviews.filter(review => review.hold);
  if (held.length) {
    const reason = [...new Set(held.map(review => review.reason))].join("; ");
    const reviewKeys = [...new Set(held.map(reviewKey))];
    const previous = findHold(store, briefId);
    const sameHold = previous?.reason === reason && previous.reviewKeys.length === reviewKeys.length &&
      reviewKeys.every(key => previous.reviewKeys.includes(key));
    const origin = (sameHold ? previous.runId : undefined) ?? runId;
    Object.defineProperty(store.holds, briefId, { value: { reason, reviewKeys, ...(origin ? { runId: origin } : {}) }, enumerable: true,
      configurable: true, writable: true });
  }
  return keys;
}
