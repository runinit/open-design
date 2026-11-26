import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { listFiles, mimeFor } from '../src/projects.js';

const tempRoots: string[] = [];

async function makeProjectsRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'od-project-files-'));
  tempRoots.push(root);
  return path.join(root, 'projects');
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('listFiles', () => {
  it('includes the absolute local path for each visible project file', async () => {
    const projectsRoot = await makeProjectsRoot();
    const projectId = 'project-1';
    const projectDir = path.join(projectsRoot, projectId);
    const filePath = path.join(projectDir, 'alpha.html');
    await mkdir(projectDir, { recursive: true });
    await writeFile(filePath, '<!doctype html>');

    const files = await listFiles(projectsRoot, projectId);

    expect(files).toEqual([
      expect.objectContaining({
        name: 'alpha.html',
        path: 'alpha.html',
        localPath: filePath,
      }),
    ]);
  });

  it('lists Rust UI sources as code and WASM as binary without listing build trees', async () => {
    const projectsRoot = await makeProjectsRoot();
    const projectId = 'rust-ui';
    const projectDir = path.join(projectsRoot, projectId);
    const sourceFiles = ['main.rs', 'Cargo.toml', 'app.slint', 'shader.wgsl'];
    await mkdir(path.join(projectDir, 'dist'), { recursive: true });
    await mkdir(path.join(projectDir, 'target', 'debug'), { recursive: true });
    await Promise.all([
      ...sourceFiles.map((name) => writeFile(path.join(projectDir, name), 'source')),
      writeFile(path.join(projectDir, 'app_bg.wasm'), '\0asm'),
      writeFile(path.join(projectDir, 'dist', 'index.html'), '<!doctype html>'),
      writeFile(path.join(projectDir, 'target', 'debug', 'app'), 'binary'),
    ]);

    const files = await listFiles(projectsRoot, projectId);

    expect(Object.fromEntries(files.map(({ name, kind }) => [name, kind]))).toEqual({
      ...Object.fromEntries(sourceFiles.map((name) => [name, 'code'])),
      'app_bg.wasm': 'binary',
    });
    for (const name of sourceFiles) expect(mimeFor(name)).toBe('text/plain; charset=utf-8');
    expect(mimeFor('app_bg.wasm')).toBe('application/wasm');
  });
});
