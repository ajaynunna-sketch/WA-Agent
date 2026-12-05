// Reads "Ravi and Suresh are my team", "Ravi is my designer and Suresh does SEO", "tag Sharma as client":
// who is being labelled, with what role. Pure and deterministic; anything it can't read plainly is null
// (the caller then asks a small LLM, or the owner).
import type { ContactLabelT } from '../profile/profile.js';

export interface AssignedPerson { name: string; role?: string }
export interface Assignment { people: AssignedPerson[]; label: ContactLabelT | null }

/** Role words that mean family; business roles (BUSINESS_ROLES) mean other; any other role word implies team. */
export const FAMILY_ROLES: ReadonlySet<string> = new Set([
  'brother', 'sister', 'wife', 'husband', 'mom', 'mother', 'dad', 'father', 'amma', 'nanna', 'appa', 'papa', 'mummy',
  'son', 'daughter', 'bhai', 'akka', 'anna', 'didi', 'chelli', 'thambi',
]);

/** Role words for people outside the business (not team): their messages are not the owner's own. */
export const BUSINESS_ROLES: ReadonlySet<string> = new Set([
  'supplier', 'vendor', 'partner', 'dealer', 'distributor', 'contractor', 'consultant', 'agency',
]);

/**
 * The label a role implies: family for family words ("my sister"), other for business roles ("my supplier"), team for
 * anything else ("my designer"). A role of several words is read by its last word ("site engineer", "steel supplier").
 */
export function roleLabel(role: string): ContactLabelT {
  const r = role.toLowerCase().trim();
  const last = r.split(/\s+/).at(-1) ?? r;
  if (FAMILY_ROLES.has(r)) return 'family';
  return BUSINESS_ROLES.has(r) || BUSINESS_ROLES.has(last) ? 'other' : 'team';
}

export const LABEL_WORDS: Readonly<Record<string, ContactLabelT>> = {
  client: 'client', clients: 'client', customer: 'client', customers: 'client',
  lead: 'lead', leads: 'lead', vip: 'vip', vips: 'vip',
  team: 'team', staff: 'team', employee: 'team', employees: 'team', family: 'family',
};
/** Words that are never (part of) a person's name. */
const NOT_NAME = new Set([
  'he', 'she', 'it', 'this', 'that', 'they', 'there', 'here', 'who', 'what', 'which', 'anyone', 'someone', 'everyone',
  'everybody', 'anybody', 'somebody', 'nobody', 'all', 'both', 'these', 'those', 'i', 'me', 'you', 'we', 'us', 'my', 'our',
  'his', 'her', 'him', 'them', 'one', 'contact', 'number', 'tag', 'save', 'mark', 'label', 'the', 'a', 'an', 'is', 'are',
]);
/** Words that are not a role ("Ravi is a good one", "Ravi is my priority", "does the payments late"). */
const NOT_ROLE = new Set([
  'one', 'person', 'guy', 'contact', 'number', 'good', 'bad', 'new', 'same', 'only', 'just', 'fine', 'ok', 'okay', 'not',
  'no', 'very', 'really', 'and', 'or', 'but', 'is', 'are', 'the', 'who', 'that',
  'priority', 'pain', 'problem', 'headache', 'favourite', 'favorite', 'best', 'worst', 'liar', 'enemy',
  'late', 'early', 'always', 'never', 'sometimes', 'well', 'badly', 'daily', 'today', 'tomorrow', 'yesterday', 'properly',
  'wrong', 'slowly', 'quickly', 'group',
]);
/** Roles read after "a"/"an" ("Ravi is a designer"); after "my"/"our" any role word not in NOT_ROLE is read. */
export const KNOWN_ROLES: ReadonlySet<string> = new Set([
  'designer', 'developer', 'seo', 'accountant', 'manager', 'assistant', 'editor', 'writer', 'photographer', 'driver',
  'cook', 'chef', 'cashier', 'intern', 'staff', 'doctor', 'receptionist', 'nurse', ...BUSINESS_ROLES, ...FAMILY_ROLES,
]);
/** Words after "&" / "and" that belong to a firm's name ("Sharma & Sons", "Sharma and co"). */
const FIRM = String.raw`(?:co|sons|company|brothers|bros|associates|enterprises|traders)\b`;
/** "now", "too", "from today": said after the role, not part of it. */
const TRAILING = /\s+(?:now|too|also|again|only|anymore|from now(?: on)?|from today(?: onwards?)?)$/i;
const QUESTION = /^\s*(?:what|what's|whats|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|has|have|had|can|could|will|would|should|any|anyone)\b/i;
const FILLER = /^(?:(?:ok|okay|so|also|and|fyi|btw|note|please|pls|just|hey|hi)\s+)+/i;
const WORD = /^[\p{L}][\p{L}'’&/-]*$/u;
const SEPARATORS = /\s*;\s*|\s*\.\s+|\s*,\s*and\s+|\s+and\s+|\s*\n+\s*/gi;

interface Entry { name: string; role?: string; label: ContactLabelT }

function names(s: string): string[] | null {
  const parts = s.split(new RegExp(String.raw`\s*(?:,|\+|(?:&|\band\b)(?!\s*${FIRM}))\s*`, 'i')).map((x) => x.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  for (const p of parts) {
    const words = p.split(/\s+/);
    if (words.length > 4 || !words.every((w) => w === '&' || WORD.test(w.replace(/\.$/, '')))) return null;
    if (words.some((w) => NOT_NAME.has(w.toLowerCase()))) return null;
  }
  return parts;
}

/** "designer", "team", "team designer", "sister" → a label and/or role; null when it isn't one. */
function describe(desc: string, maxWords = 3): { label: ContactLabelT | null; role?: string } | null {
  const words = desc.trim().split(/\s+/).filter((w) => w && !/^members?$/i.test(w));
  if (words.length === 0 || words.length > maxWords || !words.every((w) => WORD.test(w))) return null;
  const lower = words.map((w) => w.toLowerCase());
  if (lower.some((w) => NOT_ROLE.has(w))) return null;
  const isLabel = lower.map((w) => LABEL_WORDS[w] ?? null);
  if (isLabel.every(Boolean)) return { label: isLabel[0]! };
  // "team designer": a label word first, then the role; a label word anywhere else isn't read.
  if (isLabel.slice(1).some(Boolean)) return null;
  if (isLabel[0]) return { label: isLabel[0], role: words.slice(1).join(' ') };
  return { label: null, role: words.join(' ') };
}

export { describe as labelAndRole };

/** Only label words ("team", "my clients", "on my team"), for forms with no determiner. */
function labelOnly(desc: string): ContactLabelT | null {
  const d = describe(desc.replace(/^(?:(?:in|on|part of|from|of|my|our|the)\s+)+/i, ''));
  return d && d.label && !d.role ? d.label : null;
}

const POSSESSIVE = /^(.+?)\s+(?:mana|maa|naa|hamara|hamari|hamare|mera|meri|mere|apna|apni|en|enga|engal|namma)\s+(.+?)(?:\s+(?:hai|hain|undi))?$/i;

function clause(text: string): Entry[] | null {
  let s = text.trim().replace(FILLER, '').replace(/[.!]+$/, '').replace(/\s+(?:pls|plz|please)$/i, '').trim();
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(TRAILING, ''); }
  let who: string | undefined;
  let d: { label: ContactLabelT | null; role?: string } | null = null;
  let m: RegExpExecArray | null;
  if ((m = /^(?:tag|mark|label|save|add|put|set)\s+(.+?)\s+(as|in|into|to|under)\s+(?:(?:my|our|the|a|an)\s+)*(.+)$/i.exec(s))) {
    who = m[1];
    // "tag X as designer" names a role; "put X in the team" only a label ("add Ravi to the group" is neither).
    if (m[2]!.toLowerCase() === 'as') d = describe(m[3]!);
    else { const l = labelOnly(m[3]!); d = l ? { label: l } : null; }
  } else if ((m = /^(.+?)\s+(?:does|do|handles|handle|manages|manage|looks after|look after|takes care of)\s+(?:(?:my|our|the|all)\s+)*(.+)$/i.exec(s))) {
    who = m[1];
    const r = describe(m[2]!, 2);
    d = r && r.label === null ? r : null;
  } else if ((m = /^(.+?)(?:\s+(?:is|are)\s+|['’]s\s+)(.+)$/i.exec(s))) {
    who = m[1];
    const rest = m[2]!;
    const det = /^(?:(?:my|our|a|an)\s+)+/i.exec(rest);
    if (det) {
      d = describe(rest.slice(det[0].length));
      // "is a/an X" reads X only as a label or a known role ("Ravi is a liar" is not one).
      const article = !/\b(?:my|our)\b/i.test(det[0]);
      if (article && d?.role && !KNOWN_ROLES.has(d.role.split(' ').at(-1)!.toLowerCase())) d = null;
    }
    else { const l = labelOnly(rest); d = l ? { label: l } : null; }
  } else if ((m = POSSESSIVE.exec(s))) {
    who = m[1];
    d = describe(m[2]!);
  }
  if (!who || !d) return null;
  const ns = names(who);
  if (!ns) return null;
  const label = d.label ?? (d.role ? roleLabel(d.role) : null);
  if (!label) return null;
  return ns.map((name) => ({ name, ...(d.role ? { role: d.role } : {}), label }));
}

/** Clauses joined by ";", ".", "and" or ", and": the whole text as one clause first, then each split. */
function clauses(s: string): Entry[] | null {
  const whole = clause(s);
  if (whole) return whole;
  for (const m of s.matchAll(SEPARATORS)) {
    const left = clause(s.slice(0, m.index));
    if (!left) continue;
    const right = clauses(s.slice(m.index + m[0].length));
    if (right) return [...left, ...right];
  }
  return null;
}

/**
 * "X and Y are my team", "X, Y, Z are team", "X is my designer", "X is a client", "X does SEO", "tag X as client",
 * "X is my brother" (family). Null for questions, numbers ("2 is a lead") and anything not plainly an assignment.
 * label is null when the people's roles imply different labels ("Ravi is my designer; Lakshmi is my sister").
 */
export function parseAssignment(text: string): Assignment | null {
  const t = text.trim().replace(/\s+/g, ' ').replace(/[!.]+$/, '');
  if (!t || t.includes('?') || QUESTION.test(t)) return null;
  const entries = clauses(t);
  if (!entries) return null;
  const labels = new Set(entries.map((e) => e.label));
  const people = entries.map(({ name, role }) => (role ? { name, role } : { name }));
  if (labels.size === 1) return { people, label: entries[0]!.label };
  // Mixed labels are kept only when each person's role says it.
  return entries.every((e) => e.role && roleLabel(e.role) === e.label) ? { people, label: null } : null;
}
