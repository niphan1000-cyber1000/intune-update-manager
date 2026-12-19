import { describe, expect, it } from 'vitest';
import { normalizeDeviceScope } from '../../server/services/deviceScope.ts';

describe('normalizeDeviceScope', () => {
  it('treats only null and undefined as "no limit"', () => {
    expect(normalizeDeviceScope(null)).toBeNull();
    expect(normalizeDeviceScope(undefined)).toBeNull();
  });

  it('limits to nothing for an object that names no usable limit', () => {
    for (const value of [{}, { unknown: 1 }, { categories: 'Finance' }, [], 'everything', 42]) {
      expect(normalizeDeviceScope(value)).toEqual({ categories: [] });
    }
  });

  it('keeps valid limits, trimmed and de-duplicated', () => {
    expect(normalizeDeviceScope({ categories: [' Finance ', 'Finance', ''], groupIds: ['g1'] })).toEqual({
      categories: ['Finance'],
      groupIds: ['g1'],
    });
    expect(normalizeDeviceScope({ categories: [] })).toEqual({ categories: [] });
  });
});
