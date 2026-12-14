import { describe, expect, it } from 'vitest';
import { quarantineDecision } from './quarantine-decision.js';

describe('quarantineDecision', () => {
  it('CU-12: promoción vigente con alguien en espera → se reasigna', () => {
    expect(quarantineDecision({ active: true, hasHead: true })).toBe(
      'REASSIGN',
    );
  });

  it('CU-13: promoción vigente sin nadie en espera → el cupo queda libre', () => {
    expect(quarantineDecision({ active: true, hasHead: false })).toBe('FREE');
  });

  it('CU-15: promoción vencida → el cupo queda libre aunque haya espera', () => {
    expect(quarantineDecision({ active: false, hasHead: true })).toBe('FREE');
    expect(quarantineDecision({ active: false, hasHead: false })).toBe('FREE');
  });
});
