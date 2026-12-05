import type { Profile } from './profile.js';

/** Untrusted text: collapse whitespace and JSON-quote so it cannot forge headings. */
const q = (s: string): string => JSON.stringify(s.replace(/\s+/g, ' ').trim());

const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

export function renderProfileContext(p: Profile, opts: { forText?: string; maxExamples?: number } = {}): string {
  const max = opts.maxExamples ?? 8;
  const out: string[] = [];
  // about, definitions and people come from the owner's (or operator's) free text: quoted like rules.
  if (p.about) out.push(`About the owner: ${q(p.about)}`);
  const d = p.definitions;
  const def = (s: string): string => (s ? q(s) : '(not set)');
  out.push(`Definitions:\n- Lead: ${def(d.lead)}\n- Urgent: ${def(d.urgent)}\n- Ignore: ${def(d.ignore)}`);
  if (p.people.length) {
    out.push('People:\n' + p.people.map((x) => `- ${q(x.name)} (${x.label}${x.role ? `, ${q(x.role)}` : ''})${x.notes ? `: ${q(x.notes)}` : ''}`).join('\n'));
  }
  if (p.trackedGroups.length) {
    out.push('Tracked groups:\n' + p.trackedGroups.map((g) => `- ${g.name} [client: ${g.client}] ${g.purpose}`).join('\n'));
  }
  if (p.rules.length) out.push('Rules:\n' + p.rules.map((r) => `- ${q(r.text)}`).join('\n'));
  if (max > 0 && p.examples.length) {
    const qw = words(opts.forText ?? '');
    const scored = p.examples.map((e, i) => {
      let overlap = 0;
      for (const w of words(e.excerpt)) if (qw.has(w)) overlap++;
      return { e, i, overlap };
    });
    scored.sort((a, b) => (b.overlap > 0 ? 1 : 0) - (a.overlap > 0 ? 1 : 0) || b.overlap - a.overlap || b.i - a.i);
    out.push('Examples:\n' + scored.slice(0, max).map(({ e }) => `- ${q(e.excerpt)} => ${q(e.label)}`).join('\n'));
  }
  return out.join('\n\n');
}
