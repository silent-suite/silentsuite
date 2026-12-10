import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The etebase SDK is consumed through a pnpm patch (patches/etebase@0.43.1.patch).
// pnpm refuses a frozen install when a declared patch file is missing, so every
// image that installs dependencies must copy the patches before installing.

const repoRoot = resolve(import.meta.dirname, '../../../..');
const rootManifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
const patchedDependencies: Record<string, string> = rootManifest.pnpm?.patchedDependencies ?? {};

describe('etebase SDK patch packaging contract', () => {
  it('declares the etebase patch and ships the patch file', () => {
    expect(patchedDependencies['etebase@0.43.1']).toBe('patches/etebase@0.43.1.patch');
    for (const patchPath of Object.values(patchedDependencies)) {
      expect(existsSync(resolve(repoRoot, patchPath)), patchPath).toBe(true);
    }
  });

  it('copies patches into Dockerfile.web before the frozen dependency install', () => {
    const lines = readFileSync(resolve(repoRoot, 'Dockerfile.web'), 'utf8').split('\n');
    const install = lines.findIndex((line) => /^RUN pnpm install --frozen-lockfile\b/.test(line));
    expect(install).toBeGreaterThan(-1);
    const depsStage = lines.slice(0, install).filter((line) => /^COPY\s/.test(line));
    for (const patchPath of Object.values(patchedDependencies)) {
      const dir = patchPath.split('/')[0];
      expect(
        depsStage.some((line) => new RegExp(`^COPY\\s+${dir}/?\\s+${dir}/?$`).test(line.trim())),
        `Dockerfile.web must COPY ${dir}/ before pnpm install --frozen-lockfile`,
      ).toBe(true);
    }
  });

  it('patches every shipped SDK build with signLoginEmailChange', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/signLoginEmailChange\(/g)?.length, build).toBe(1);
      expect(source, build).toContain('"changeLoginEmail"');
    }
  });

  // etebase-js #51: the stock setContent wrote a wrong chunk-index header for content with
  // repeated chunks, and every later read of that revision failed or returned wrong text.
  it('patches every shipped SDK build with the chunk-index remap and its read check', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/EncryptedModels.js', 'dist/lib-cjs/EncryptedModels.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      // The header holds the remapped indices (the UMD build minifies msgpackEncode).
      expect(source.match(/\(\[keptIndices\]\)/g)?.length, build).toBe(1);
      expect(source.match(/throw new [\w.]+\("Invalid chunk index"\)/g)?.length, build).toBe(1);
      // The stock duplicate filter, which wrote a dropped chunk's entry into another slot, is gone.
      expect(source, build).not.toMatch(/indices\[i\] = previousIndex|\(e\[g\]=r,!1\)/);
    }
  });

  // A collection's wrapped key is not bound to its uid: every build checks each collection
  // the collection manager hands out (fetch, list, cacheLoad) against its own main item.
  it('patches every shipped SDK build to verify fetched, listed and cache-loaded collections', () => {
    const sdkRoot = resolve(dirname(createRequire(import.meta.url).resolve('etebase')), '../..');
    for (const build of ['dist/lib/Etebase.js', 'dist/lib-cjs/Etebase.js', 'dist/umd/Etebase.js']) {
      const source = readFileSync(resolve(sdkRoot, build), 'utf8');
      expect(source.match(/"Fetched collection has a different uid"/g)?.length, build).toBe(1);
      // One verify each in fetch, list and cacheLoad (minified names differ in the UMD build).
      expect(source.match(/\b\w+\.verify\(\)[;,]/g)?.length, build).toBe(3);
    }
  });
});
