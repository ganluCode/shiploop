import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { StorageError } from '../../ports/errors.js';
import { parseDocument } from 'yaml';
import { isDeepStrictEqual } from 'node:util';

// pnpm v9/v10 virtual-store encoding, including peer suffix truncation.
function pnpmFolder(snapshot: string, maxLength: number): string {
  let name = snapshot.replace(/[\\/:*?"<>|#]/g, '+');
  if (name.includes('(')) name = name.replace(/\)$/, '').replace(/\)\(|\(|\)/g, '_');
  return name.length > maxLength || name !== name.toLowerCase() && !name.startsWith('file+')
    ? name.slice(0, maxLength - 33) + '_' + createHash('sha256').update(name).digest('hex').slice(0, 32) : name;
}
function platformMatches(values: readonly string[] | undefined, current: string): boolean {
  return !values?.length || !values.includes('!' + current)
    && (values.includes(current) || values.includes('any') || values.every(value => value.startsWith('!')));
}

const fail = (reason: string, details: Record<string, unknown> = {}): never => {
  throw new StorageError('conflict', 'IntegrationDependencies', reason, { details: { reason, ...details } });
};
async function optional(path: string): Promise<Buffer | null> {
  try { return await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Copy generated dependencies with the same manifest and lock; never alias a live predecessor. */
export async function prepareIntegrationDependencies(options: {
  workspace: string; candidates: readonly string[]; stagingRoot: string; assertCurrent(): Promise<void>;
  checkKeys?: readonly string[];
}): Promise<{ outcome: 'prepared' | 'existing' | 'not_applicable'; dependencyDigest?: string }> {
  const manifest = await optional(join(options.workspace, 'package.json'));
  if (!manifest) return { outcome: 'not_applicable' };
  const pkg = JSON.parse(manifest.toString('utf8'));
  if (Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length === 0) return { outcome: 'not_applicable' };
  const locks: { path: string; bytes: Buffer }[] = [];
  for (const path of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
    const bytes = await optional(join(options.workspace, path)); if (bytes) locks.push({ path, bytes });
  }
  const packages = [...new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})])].sort();
  if (packages.some(name => !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name))) fail('integration_dependency_name_invalid');
  if (!locks.length) return fail('integration_dependencies_missing', { packages, checkKeys: options.checkKeys ?? [] });
  const dependencyDigest = createHash('sha256').update(manifest);
  for (const lock of locks) dependencyDigest.update(lock.path).update(lock.bytes);
  const digest = dependencyDigest.digest('hex');
  const target = join(options.workspace, 'node_modules');
  const existing = await lstat(target).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
  if (existing && !existing.isDirectory() && !existing.isSymbolicLink()) fail('integration_dependency_target_invalid', { packages });
  async function inspect(root: string, modules = join(root, 'node_modules')): Promise<string[]> {
    const missing: string[] = [];
    const expected = new Map<string, string | null>();
    const pnpm = locks.find(lock => lock.path === 'pnpm-lock.yaml');
    const npm = locks.find(lock => lock.path === 'package-lock.json');
    let installationVerified = false;
    if (pnpm) {
      const installed = await optional(join(modules, '.pnpm/lock.yaml'));
      if (installed) {
        const source = parseDocument(pnpm.bytes.toString('utf8')), actual = parseDocument(installed.toString('utf8'));
        const sourceLock = source.errors.length ? null : source.toJS();
        if (sourceLock && !actual.errors.length && isDeepStrictEqual(sourceLock, actual.toJS())) {
          const metadataBytes = await optional(join(modules, '.modules.yaml'));
          const metadata = metadataBytes ? parseDocument(metadataBytes.toString('utf8')) : null;
          const maxLength = metadata && !metadata.errors.length ? metadata.toJS()?.virtualStoreDirMaxLength ?? 120 : 120;
          if (!Number.isSafeInteger(maxLength) || maxLength < 34 || maxLength > 1000) return packages;
          const importer = sourceLock.importers?.['.'];
          installationVerified = !!importer;
          for (const name of packages) {
            const dep = importer?.dependencies?.[name] ?? importer?.devDependencies?.[name];
            const specifier = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
            if (dep?.specifier !== specifier) installationVerified = false;
            if (dep && typeof dep.version === 'string') {
              const version = dep.version.split('(')[0]!;
              const resolution = sourceLock.packages?.[`${name}@${version}`]?.resolution;
              if (version.startsWith('file:')) {
                if (resolution?.type !== 'directory' || version !== 'file:' + resolution.directory) installationVerified = false;
                else expected.set(name, null);
              } else expected.set(name, version);
            }
          }
          const variants = new Map<string, string[]>();
          for (const key of Object.keys(sourceLock.snapshots ?? {})) {
            const base = key.split('(')[0]!;
            variants.set(base, [...(variants.get(base) ?? []), key]);
          }
          for (const [key, entry] of Object.entries(sourceLock.packages ?? {}) as [string, {
            optional?: boolean; os?: string[]; cpu?: string[]; resolution?: { type?: string; directory?: string };
          }][]) {
            // pnpm v9 virtual-store names encode scoped names and peer suffixes.
            const separator = key.indexOf('@', key.startsWith('@') ? key.indexOf('/') : 0);
            if (separator < 1) { installationVerified = false; continue; }
            const name = key.slice(0, separator);
            if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name)) { installationVerified = false; continue; }
            const version = key.slice(separator + 1).split('(')[0]!;
            const local = version.startsWith('file:');
            if (local && (entry.resolution?.type !== 'directory' || version !== 'file:' + entry.resolution.directory)) {
              missing.push(name); continue;
            }
            const snapshots = variants.get(key) ?? [];
            for (const snapshot of snapshots.length ? snapshots : [key]) {
              const optionalPackage = entry.optional || sourceLock.snapshots?.[snapshot]?.optional === true;
              if (optionalPackage && (!platformMatches(entry.os, process.platform) || !platformMatches(entry.cpu, process.arch))) continue;
              const folder = pnpmFolder(snapshot, maxLength);
              const bytes = await optional(join(modules, '.pnpm', folder, 'node_modules', name, 'package.json'));
              if (!bytes && optionalPackage) continue;
              try {
                const installed = bytes && JSON.parse(bytes.toString('utf8'));
                if (!installed || (local ? installed.name !== name || typeof installed.version !== 'string' || !installed.version
                  : installed.version !== version)) missing.push(name);
              }
              catch { missing.push(name); }
            }
          }
        }
      }
    } else if (npm) {
      const installed = await optional(join(modules, '.package-lock.json'));
      if (installed) {
        let source, actual;
        try { source = JSON.parse(npm.bytes.toString('utf8')); actual = JSON.parse(installed.toString('utf8')); }
        catch { return packages; }
        installationVerified = !!source.packages && !!actual.packages;
        for (const [path, entry] of Object.entries(source.packages ?? {}) as [string, { version?: string; resolved?: string; optional?: boolean; link?: boolean }][]) {
          if (!path.startsWith('node_modules/') || entry.link) continue;
          const found = actual.packages?.[path];
          if ((!found && !entry.optional) || (found && (found.version !== entry.version || found.resolved !== entry.resolved))) installationVerified = false;
          if (found) {
            const bytes = await optional(join(modules, path.slice('node_modules/'.length), 'package.json'));
            if (!bytes) { if (!entry.optional) missing.push(path); }
            else { try { if (JSON.parse(bytes.toString('utf8')).version !== entry.version) missing.push(path); } catch { missing.push(path); } }
          }
        }
        for (const name of packages) {
          const declared = source.packages?.['']?.dependencies?.[name] ?? source.packages?.['']?.devDependencies?.[name];
          if (declared !== (pkg.dependencies?.[name] ?? pkg.devDependencies?.[name])) installationVerified = false;
          const version = source.packages?.[`node_modules/${name}`]?.version;
          if (version) expected.set(name, version);
        }
      }
    }
    for (const name of packages) {
      const bytes = await optional(join(modules, name, 'package.json'));
      if (!bytes) { missing.push(name); continue; }
      try {
        const installed = JSON.parse(bytes.toString('utf8'));
        if (!expected.has(name) || (expected.get(name) === null
          ? installed.name !== name || typeof installed.version !== 'string' || !installed.version
          : expected.get(name) !== installed.version)) missing.push(name);
      } catch { missing.push(name); }
    }
    return installationVerified ? missing : packages;
  }
  const incomplete = existing && !existing.isSymbolicLink() ? await inspect(options.workspace) : packages;
  if (existing && !incomplete.length) {
    await options.assertCurrent();
    return { outcome: 'existing', dependencyDigest: digest };
  }
  const matches = async (root: string) => {
    const sourceManifest = await optional(join(root, 'package.json'));
    if (!sourceManifest?.equals(manifest)) return false;
    for (const lock of locks) { const bytes = await optional(join(root, lock.path)); if (!bytes?.equals(lock.bytes)) return false; }
    return true;
  };
  for (const candidate of [...new Set(options.candidates)]) {
    if (candidate === options.workspace || !await matches(candidate) || (await inspect(candidate)).length) continue;
    const source = join(candidate, 'node_modules');
    const stat = await lstat(source).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    await options.assertCurrent();
    await mkdir(options.stagingRoot, { recursive: true, mode: 0o700 });
    const staging = join(options.stagingRoot, randomUUID());
    try {
      await cp(source, staging, { recursive: true, dereference: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
      await options.assertCurrent();
      if (!await matches(candidate) || !await matches(options.workspace) || (await inspect(candidate)).length
        || (await inspect(options.workspace, staging)).length) fail('integration_dependency_source_changed', { checkKeys: options.checkKeys ?? [] });
      // Preserve a previous generated tree for review; never delete it as a side effect of checking.
      const previous = existing ? join(options.stagingRoot, `retained-${randomUUID()}`) : null;
      if (previous) await rename(target, previous);
      try { await rename(staging, target); }
      catch (error) { if (previous) await rename(previous, target); throw error; }
      return { outcome: 'prepared', dependencyDigest: digest };
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  return fail(existing ? 'integration_dependencies_incomplete' : 'integration_dependencies_missing', { packages: incomplete, checkKeys: options.checkKeys ?? [] });
}
