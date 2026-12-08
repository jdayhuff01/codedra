import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IndexedFile } from '../src/host/indexer/fileIndexer';
import { MIGRATIONS } from '../src/host/store/migrations';
import { Store } from '../src/host/store/store';

let dir: string;
let store: Store;

const file = (p: string, hash: string, status: IndexedFile['status'] = 'pending'): IndexedFile => ({
  path: p,
  language: 'typescript',
  sizeBytes: 10,
  lineCount: 1,
  contentHash: status === 'ignored' ? null : hash,
  status,
  reason: status === 'ignored' ? 'too large' : null,
});

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'codedra-store-'));
  store = new Store(path.join(dir, 'codedra.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Store', () => {
  it('applies migrations once and survives reopening', () => {
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
    store.close();
    store = new Store(path.join(dir, 'codedra.db'));
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
  });

  it('creates one project per root path', () => {
    const a = store.getOrCreateProject('/repo', 'repo');
    const b = store.getOrCreateProject('/repo', 'repo');
    expect(b.id).toBe(a.id);
    store.updateProjectDetection(a.id, ['typescript'], ['express']);
    expect(store.findProject('/repo')).toMatchObject({ detectedLanguages: ['typescript'], detectedFrameworks: ['express'] });
  });

  it('tracks scans and the last scan', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    const scan = store.createScan(project.id, 'full', 'abc123');
    expect(scan).toMatchObject({ status: 'running', stage: 'indexing' });
    store.updateScan(scan.id, { status: 'complete', stage: null, filesTotal: 12, filesSkipped: 2 });
    expect(store.getLastScan(project.id)).toMatchObject({ id: scan.id, status: 'complete', filesTotal: 12, filesSkipped: 2 });
  });

  it('marks scans interrupted by a restart as failed', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    const scan = store.createScan(project.id, 'full', null);
    store.failInterruptedScans(project.id);
    expect(store.getScan(scan.id)).toMatchObject({ status: 'failed' });
  });

  it('syncs files: adds, keeps unchanged, updates changed and removes deleted', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    expect(store.syncFiles(project.id, [file('a.ts', '1'), file('b.ts', '2'), file('c.ts', '3')])).toEqual({
      added: 3,
      changed: 0,
      unchanged: 0,
      removed: 0,
      removedIds: [],
    });
    expect(store.syncFiles(project.id, [file('a.ts', '1'), file('b.ts', '2b'), file('d.ts', '4')])).toEqual({
      added: 1,
      changed: 1,
      unchanged: 1,
      removed: 1,
      removedIds: [],
    });
    expect(store.countFilesByStatus(project.id)).toEqual({ pending: 3 });
  });

  it('keeps removed files until deleteFiles when asked to', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    store.syncFiles(project.id, [file('a.ts', '1'), file('b.ts', '2')]);
    const result = store.syncFiles(project.id, [file('a.ts', '1')], { keepRemoved: true });
    expect(result).toMatchObject({ removed: 1 });
    expect(result.removedIds).toHaveLength(1);
    expect(store.countFilesByStatus(project.id)).toEqual({ pending: 2 });
    store.deleteFiles(result.removedIds);
    expect(store.countFilesByStatus(project.id)).toEqual({ pending: 1 });
  });

  it('updates a file that becomes ignored', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    store.syncFiles(project.id, [file('a.ts', '1')]);
    expect(store.syncFiles(project.id, [file('a.ts', '1', 'ignored')])).toMatchObject({ changed: 1 });
    expect(store.countFilesByStatus(project.id)).toEqual({ ignored: 1 });
  });

  it('rolls back a failed transaction', () => {
    const project = store.getOrCreateProject('/repo', 'repo');
    expect(() =>
      store.transaction(() => {
        store.updateProjectDetection(project.id, ['python'], []);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.findProject('/repo')?.detectedLanguages).toEqual([]);
  });

  it('enforces foreign keys', () => {
    expect(() => store.createScan('no-such-project', 'full', null)).toThrow();
  });
});
