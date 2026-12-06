import { describe, expect, it } from 'vitest';
import {
  compareStableSemver,
  parseStableSemver,
  updateApplyRequestSchema,
  updateDismissRequestSchema,
  updaterUrlSchema,
} from './updates.js';

describe('updates semver helpers', () => {
  it('parses stable versions and rejects prereleases or build suffixes', () => {
    expect(parseStableSemver('v0.2.1')).toEqual([0, 2, 1]);
    expect(parseStableSemver('1.12.3')).toEqual([1, 12, 3]);
    expect(parseStableSemver('0.2.0-rc.1')).toBeNull();
    expect(parseStableSemver('0.2.0-beta.2')).toBeNull();
    expect(parseStableSemver('0.2.0+meta')).toBeNull();
    expect(parseStableSemver('main')).toBeNull();
  });

  it('compares stable versions accurately', () => {
    expect(compareStableSemver('v0.2.0', '0.1.9')).toBe(1);
    expect(compareStableSemver('0.1.0', 'v0.1.0')).toBe(0);
    expect(compareStableSemver('0.1.0', '0.1.1')).toBe(-1);
    expect(compareStableSemver('1.0.0-alpha.1', '0.9.0')).toBeNull();
  });
});

describe('updates request & URL schemas', () => {
  it('validates updaterUrlSchema safely', () => {
    expect(updaterUrlSchema.safeParse('http://updater:9090/v1/update').success).toBe(true);
    expect(updaterUrlSchema.safeParse('https://ops.example.com/update').success).toBe(true);
    expect(updaterUrlSchema.safeParse(null).success).toBe(true);
    expect(updaterUrlSchema.safeParse('ftp://updater:9090').success).toBe(false);
    expect(updaterUrlSchema.safeParse('https://user:pass@ops.example.com/update').success).toBe(
      false,
    );
    expect(updaterUrlSchema.safeParse('').success).toBe(false);
  });

  it('requires sha256 digest in apply and dismiss schemas', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(updateApplyRequestSchema.safeParse({ targetDigest: digest }).success).toBe(true);
    expect(
      updateApplyRequestSchema.safeParse({ targetDigest: digest, createBackup: false }).success,
    ).toBe(true);
    expect(updateApplyRequestSchema.safeParse({ targetDigest: 'latest' }).success).toBe(false);
    expect(updateDismissRequestSchema.safeParse({ digest }).success).toBe(true);
    expect(updateDismissRequestSchema.safeParse({ digest: null }).success).toBe(true);
    expect(updateDismissRequestSchema.safeParse({ digest: 'v1.0.0' }).success).toBe(false);
  });
});
