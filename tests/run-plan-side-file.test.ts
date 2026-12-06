import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeSideFile } from '../src/timeline/run-plan.js';

// A disk that fills up while a side file is written.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      file.writeFile = async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      };
      return file;
    },
  };
});

describe('writeSideFile on a full disk', () => {
  it('leaves no partial file behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mmc-side-full-'));
    try {
      await expect(writeSideFile(join(dir, 'tl-text.txt'), 'line')).rejects.toThrow(/ENOSPC/);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
