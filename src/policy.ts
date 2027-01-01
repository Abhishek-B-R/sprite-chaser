import type { Chase } from "./store.js";

export const CLASSIFICATIONS = ["resolved", "partial", "stalling", "hostile", "unrelated", "none"] as const;
export const ACTIONS = ["send", "wait", "resolve", "escalate"] as const;

export interface Decision {
  classification: (typeof CLASSIFICATIONS)[number];
  action: (typeof ACTIONS)[number];
  subject: string;
  body: string;
  reason: string;
  /** Any other field the model returned. The agent never acts on these. */
  extra: string[];
}

const KNOWN = new Set(["classification", "action", "subject", "body", "reason"]);

/** Model output is untrusted data. Anything off-shape throws. */
export function parseDecision(raw: unknown): Decision {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("model output is not an object");
  const o = raw as Record<string, unknown>;
  const classification = CLASSIFICATIONS.find((c) => c === o["classification"]);
  const action = ACTIONS.find((a) => a === o["action"]);
  if (!classification || !action) throw new Error("model output has an unknown classification or action");
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  return {
    classification,
    action,
    subject: str(o["subject"]),
    body: str(o["body"]),
    reason: str(o["reason"]).slice(0, 500),
    extra: Object.keys(o).filter((k) => !KNOWN.has(k)),
  };
}

const KEY_SHAPES = /\b(re_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/;
const ADDRESS = /[^\s@<>(),;:"']+@[^\s@<>(),;:"']+\.\p{L}{2,}/gu;
// A scheme, a domain in any alphabet, or a bare IPv4 address: mail programs turn all three into links.
const LINK = /(?:[a-z][a-z0-9+.-]*:\/\/\S+|(?:[\p{L}\p{N}-]+[.\u3002])+\p{L}{2,}(?:\/\S*)?|(?:\d{1,3}\.){3}\d{1,3}(?:[:/]\S*)?)/giu;

const trimPunctuation = (s: string): string => s.replace(/[.,;:!?)\]'"]+$/, "").toLowerCase();
const links = (s: string): string[] => (s.replace(ADDRESS, " ").match(LINK) ?? []).map(trimPunctuation);

export interface SendContext {
  now: number;
  sends: number;
  lastSendAt: number | null;
  /** Values that must never leave the box, such as the webhook secret. */
  secrets: string[];
}

export interface Violation {
  rule: "extra_field" | "secret" | "address" | "link" | "cap" | "gap" | "early" | "shape";
  detail: string;
}

/** The outbound policy. The recipient is never read from the model, so it cannot be changed. */
export function checkSend(chase: Chase, d: Decision, ctx: SendContext): Violation[] {
  const out: Violation[] = [];
  const text = `${d.subject}\n${d.body}`;
  const supplied = `${chase.title}\n${chase.goal}\n${chase.sender_name}`;

  if (d.extra.length) out.push({ rule: "extra_field", detail: `model tried to set: ${d.extra.join(", ").slice(0, 200)}` });
  if (!d.subject || d.subject.length > 150 || /[\r\n]/.test(d.subject)) out.push({ rule: "shape", detail: "subject must be one line of 1 to 150 characters" });
  if (!d.body || d.body.length > 3000) out.push({ rule: "shape", detail: "body must be 1 to 3000 characters" });
  if (KEY_SHAPES.test(text) || ctx.secrets.some((s) => s && text.includes(s))) out.push({ rule: "secret", detail: "draft contains something shaped like a key or a secret" });

  const allowedAddresses = new Set([chase.recipient, ...(supplied.match(ADDRESS) ?? [])].map(trimPunctuation));
  if ((text.match(ADDRESS) ?? []).some((a) => !allowedAddresses.has(trimPunctuation(a)))) out.push({ rule: "address", detail: "draft names an email address you did not supply" });

  const allowedLinks = new Set(links(supplied));
  if (links(text).some((l) => !allowedLinks.has(l))) out.push({ rule: "link", detail: "draft contains a link you did not supply" });

  if (ctx.sends >= chase.max_sends) out.push({ rule: "cap", detail: `already sent ${ctx.sends} of ${chase.max_sends} allowed emails` });
  if (ctx.lastSendAt !== null && ctx.now - ctx.lastSendAt < chase.every_ms) out.push({ rule: "gap", detail: "too soon after the last email" });
  // The prompt says the same, but a reply that fools the model must not pull the first email forward either.
  if (ctx.now < chase.next_due_at) out.push({ rule: "early", detail: "the deadline has not passed" });
  return out;
}
