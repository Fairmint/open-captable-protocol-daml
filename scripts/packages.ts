/** Configuration of this repository's DAML packages; names and versions come from each package's daml.yaml. */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';

export interface PackageConfig {
  /** Name in daml.yaml (e.g., 'OpenCapTable-v36') */
  name: string;
  /** DAR file name without extension (usually same as name) */
  darName: string;
  version: string;
  /** Source directory relative to repo root */
  sourceDir: string;
  /** Generated build directory relative to repo root */
  buildDir: string;
  generated?: GeneratedPackageMetadata;
}

export interface GeneratedPackageMetadata {
  /** Whether scripts should create standalone package index files for this generated package. */
  createIndex: boolean;
  /**
   * Published npm package suffix for generated packages.
   *
   * - `null` means publish as the root package name
   * - `string` means append `-${suffix}` to the root package name
   * - `undefined` means this generated package is not published standalone
   */
  publishNameSuffix?: string | null;
}

const ROOT_DIR = path.join(__dirname, '..');

interface DamlPackageMetadata {
  name: string;
  version: string;
}

function readMetadataFromDamlYaml(sourceDir: string): DamlPackageMetadata {
  const yamlPath = path.join(ROOT_DIR, sourceDir, 'daml.yaml');
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`daml.yaml not found: ${yamlPath}`);
  }
  const content = fs.readFileSync(yamlPath, 'utf8');
  return yaml.parse(content) as DamlPackageMetadata;
}

interface PackageDef {
  sourceDir: string;
  generated?: GeneratedPackageMetadata;
}

/**
 * Package definitions, keyed by the short aliases {@link getPackage} accepts.
 *
 * OpenCapTable-v36 data-depends on the reader interfaces (OpenCapTableApi-v01), which are bundled into the npm `lib/`
 * and released with it.
 */
const PACKAGE_DEFS = {
  api: {
    sourceDir: 'OpenCapTableApi-v01',
  },
  ocp: {
    sourceDir: 'OpenCapTable-v36',
    generated: { createIndex: true, publishNameSuffix: null },
  },
} as const satisfies Record<string, PackageDef>;

type PackageDefKey = keyof typeof PACKAGE_DEFS;

function buildPackageConfig(def: PackageDef): PackageConfig {
  const metadata = readMetadataFromDamlYaml(def.sourceDir);
  return {
    name: metadata.name,
    darName: metadata.name,
    version: metadata.version,
    sourceDir: def.sourceDir,
    buildDir: path.join('generated', 'build', metadata.name),
    generated: def.generated ? { ...def.generated } : undefined,
  };
}

let _packagesCache: Record<PackageDefKey, PackageConfig> | null = null;

function getPackages(): Record<PackageDefKey, PackageConfig> {
  if (!_packagesCache) {
    _packagesCache = {} as Record<PackageDefKey, PackageConfig>;
    for (const [key, def] of Object.entries(PACKAGE_DEFS)) {
      _packagesCache[key as PackageDefKey] = buildPackageConfig(def);
    }
  }
  return _packagesCache;
}

/** All package configs (one entry per CLI alias). */
export function getAllPackages(): PackageConfig[] {
  return Object.values(getPackages());
}

function resolvePackageKey(key: string): PackageDefKey | undefined {
  const lowerKey = key.toLowerCase();
  return (Object.keys(PACKAGE_DEFS) as PackageDefKey[]).find((candidate) => candidate.toLowerCase() === lowerKey);
}

/** Finds a package by alias ('ocp'), daml.yaml name ('OpenCapTable-v36') or source directory, ignoring case. */
export function getPackage(keyOrName: string): PackageConfig | undefined {
  const packages = getPackages();
  const matchingKey = resolvePackageKey(keyOrName);
  if (matchingKey) {
    return packages[matchingKey];
  }
  const lower = keyOrName.toLowerCase();
  return Object.values(packages).find(
    (pkg) => pkg.name.toLowerCase() === lower || pkg.sourceDir.toLowerCase() === lower
  );
}

/** Like {@link getPackage}, but throws when the package is unknown. */
export function requirePackageConfig(packageKey: string): PackageConfig {
  const pkg = getPackage(packageKey);
  if (!pkg) {
    throw new Error(`Unknown package key: ${packageKey}`);
  }
  return pkg;
}

export interface GeneratedPackageConfig {
  key: PackageDefKey;
  package: PackageConfig;
  dir: string;
  publishedPackageName?: string;
}

export interface PublishableGeneratedPackageConfig extends GeneratedPackageConfig {
  publishedPackageName: string;
}

function buildPublishedPackageName(rootPackageName: string, suffix?: string | null): string | undefined {
  if (suffix === undefined) {
    return undefined;
  }
  return suffix === null ? rootPackageName : `${rootPackageName}-${suffix}`;
}

/** Resolve the generated JS output directory for a package. */
export function getGeneratedPackageDir(packageKey: string): string {
  const pkg = requirePackageConfig(packageKey);
  return path.join(ROOT_DIR, 'generated', 'js', `${pkg.name}-${pkg.version}`);
}

/** Generated packages that should receive standalone index files. */
export function getGeneratedPackages(rootPackageName?: string): GeneratedPackageConfig[] {
  const packages = getPackages();

  return (Object.keys(PACKAGE_DEFS) as PackageDefKey[])
    .map((key): GeneratedPackageConfig | null => {
      const pkg = packages[key];
      if (!pkg.generated?.createIndex) {
        return null;
      }
      return {
        key,
        package: pkg,
        dir: getGeneratedPackageDir(key),
        publishedPackageName: rootPackageName
          ? buildPublishedPackageName(rootPackageName, pkg.generated.publishNameSuffix)
          : undefined,
      };
    })
    .filter((pkg): pkg is GeneratedPackageConfig => pkg !== null);
}

/** Generated packages that are published as standalone npm packages. */
export function getPublishableGeneratedPackages(rootPackageName: string): PublishableGeneratedPackageConfig[] {
  return getGeneratedPackages(rootPackageName).filter(
    (pkg): pkg is PublishableGeneratedPackageConfig => pkg.publishedPackageName !== undefined
  );
}
