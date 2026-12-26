import { describe, expect, it } from 'vitest';
import { minecraftHeapProblem, minecraftHeapWarning } from '../minecraft.js';

describe('Minecraft Java heap overrides', () => {
  it('accepts automatic sizing and valid explicit heaps below the container limit', () => {
    for (const value of [undefined, '', '2049k', '3072K', '256M', '768m', '1g', '2G', '4194303K'])
      expect(minecraftHeapProblem(value, 4096)).toBeNull();
  });

  it('warns when overriding the non-heap reserve, including just below a JVM rounding boundary', () => {
    for (const value of ['3277M', '4194303K', '4294967295'])
      expect(minecraftHeapWarning(value, 4096)).toContain('automatic 3276 MiB');
    for (const value of [undefined, '', 'bad', '3G', '3276m', '4G'])
      expect(minecraftHeapWarning(value, 4096)).toBeUndefined();
    expect(minecraftHeapWarning('14G', 16384)).toBeUndefined();
  });

  it('requires an explicit whole size larger than 2 MiB', () => {
    for (const value of [
      '4096',
      '4294967296',
      ' 1G',
      '+2G',
      '1G\n',
      '1.5G',
      '1024MB',
      '1T',
      '0M',
      '1m',
      '2M',
      '2048K',
      '999999999999999G',
    ])
      expect(minecraftHeapProblem(value)).toBeTruthy();
  });

  it('compares exact bytes in every supported unit', () => {
    for (const value of ['4G', '4096M', '4194304K', '5g'])
      expect(minecraftHeapProblem(value, 4096)).toMatch(/below the 4.0 GB limit/);
    expect(minecraftHeapProblem('1536M', 1536)).toMatch(/1536 MB/);
  });

  it('preserves legacy bytes on unrelated edits and compares them on a resize', () => {
    for (const value of ['4096', '2147483648', '4G'])
      expect(minecraftHeapProblem(value, 4096, { value, memoryMb: 4096 })).toBeNull();
    const previous = { value: '2147483648', memoryMb: 4096 };
    expect(minecraftHeapProblem(previous.value, 2048, previous)).toMatch(/below/);
    expect(minecraftHeapProblem(previous.value, 2049, previous)).toBeNull();
    expect(minecraftHeapProblem('1073741824', 4096, previous)).toMatch(/K, M or G/);
    expect(minecraftHeapProblem('', 2048, previous)).toBeNull();
  });
});
