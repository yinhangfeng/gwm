import { describe, expect, it } from 'vitest';
import { branchWorktreeDir, slotWorktreeDir } from '../paths.js';

describe('checkout encoding', () => {
  it('retains legacy defaults', () => {
    expect(branchWorktreeDir('/repo', 'standard', 'feat/a')).toBe('/repo@feat__a');
    expect(slotWorktreeDir('/repo', 'grouped', 'task/a')).toBe('/repo/@task__a');
  });
  it.each(['standard', 'grouped'] as const)(
    'escaped separates names and namespaces in %s',
    mode => {
      expect(branchWorktreeDir('/repo', mode, 'feat/a', 'escaped')).not.toBe(
        branchWorktreeDir('/repo', mode, 'feat__a', 'escaped'),
      );
      expect(branchWorktreeDir('/repo', mode, '@task', 'escaped')).not.toBe(
        slotWorktreeDir('/repo', mode, 'task', 'escaped'),
      );
      expect(branchWorktreeDir('/repo', mode, 'feat/a', 'escaped')).toContain('feat%2Fa');
    },
  );
});
