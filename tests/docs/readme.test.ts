import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const section = (heading: string): string => {
  const start = readme.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const next = readme.slice(start + heading.length).search(/\n#{2,4} /);
  return next < 0 ? readme.slice(start) : readme.slice(start, start + heading.length + next);
};
const bashBlocks = (s: string): string[] => [...s.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());

describe('README', () => {
  it('"Talking to your assistant" explains the check and that it learns from yes/no', () => {
    const s = section('## Talking to your assistant');
    expect(s).toContain('I think you want to');
    expect(s).toContain('is that right?');
    expect(s).toMatch(/Reply `yes`[^.]*\. It also remembers/);
    expect(s).toMatch(/Reply `no`/);
  });

  it('has an upgrading note about the slow first message', () => {
    expect(readme).toMatch(/Upgrading: the first message can be slow\.[^\n]*up to a minute/);
  });

  it('"Make it faster on 8 GB" gives each command in its own bash block', () => {
    const blocks = bashBlocks(section('#### Make it faster on 8 GB'));
    expect(blocks).toEqual([
      'launchctl setenv OLLAMA_KEEP_ALIVE 30m',
      'launchctl setenv OLLAMA_MAX_LOADED_MODELS 2',
      'launchctl setenv OLLAMA_NUM_PARALLEL 1',
      'ollama ps',
    ]);
    expect(section('#### Make it faster on 8 GB')).toMatch(/quit Ollama[\s\S]*open it again/i);
  });
});
