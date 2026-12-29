import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

type WorkspacePackageName =
  | '@cra2/protocol'
  | '@cra2/core'
  | '@crw2/workflow'
  | '@crw2/server'
  | '@crw2/web'
  | '@crw2/cli';

/** Workspace package name -> directory relative to the repository root. */
const workspacePackageDirs: Record<WorkspacePackageName, string> = {
  '@cra2/protocol': 'vendor/agent-protocol',
  '@cra2/core': 'vendor/agent-core',
  '@crw2/workflow': 'packages/workflow',
  '@crw2/server': 'packages/server',
  '@crw2/web': 'packages/web',
  '@crw2/cli': 'packages/cli',
};

const workspacePackageNames = Object.keys(workspacePackageDirs) as WorkspacePackageName[];

/**
 * Allowed internal dependencies per Design §3.1:
 * vendor protocol <- core <- workflow <- server <- cli; web has no M0 deps.
 */
const allowedInternalDependencies: Record<WorkspacePackageName, readonly WorkspacePackageName[]> = {
  '@cra2/protocol': [],
  '@cra2/core': ['@cra2/protocol'],
  '@crw2/workflow': ['@cra2/core', '@cra2/protocol'],
  '@crw2/server': ['@crw2/workflow'],
  '@crw2/web': ['@crw2/workflow'],
  '@crw2/cli': ['@crw2/server', '@crw2/workflow'],
};

interface PackageManifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function packageDir(name: WorkspacePackageName): string {
  return path.join(repoRoot, ...workspacePackageDirs[name].split('/'));
}

function readManifest(name: WorkspacePackageName): PackageManifest {
  return JSON.parse(readFileSync(path.join(packageDir(name), 'package.json'), 'utf8')) as PackageManifest;
}

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

function importSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.add(specifier);
    }
  }
  return [...specifiers];
}

function workspaceNameFromSpecifier(specifier: string): WorkspacePackageName | undefined {
  const match = /^(@[^/]+\/[^/]+)/.exec(specifier);
  if (match?.[1] === undefined) return undefined;
  const name = match[1];
  return (workspacePackageNames as string[]).includes(name)
    ? (name as WorkspacePackageName)
    : undefined;
}

function workspaceNameFromRelativeImport(
  filePath: string,
  specifier: string,
  ownPackage: WorkspacePackageName,
): WorkspacePackageName | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const resolved = path.resolve(path.dirname(filePath), specifier);
  const ownDir = packageDir(ownPackage);
  if (resolved === ownDir || resolved.startsWith(`${ownDir}${path.sep}`)) return undefined;
  for (const name of workspacePackageNames) {
    const targetDir = packageDir(name);
    if (resolved === targetDir || resolved.startsWith(`${targetDir}${path.sep}`)) {
      return name;
    }
  }
  return undefined;
}

interface InternalImport {
  file: string;
  specifier: string;
  target: WorkspacePackageName;
}

function collectInternalImports(name: WorkspacePackageName): InternalImport[] {
  const imports: InternalImport[] = [];
  for (const area of ['src', 'test']) {
    for (const file of collectTsFiles(path.join(packageDir(name), area))) {
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const target =
          workspaceNameFromSpecifier(specifier) ??
          workspaceNameFromRelativeImport(file, specifier, name);
        if (target !== undefined) {
          imports.push({ file: path.relative(repoRoot, file), specifier, target });
        }
      }
    }
  }
  return imports;
}

function declaredInternalDependencies(name: WorkspacePackageName): string[] {
  const manifest = readManifest(name);
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ].filter((dependency) => (workspacePackageNames as string[]).includes(dependency));
}

function declaredWorkspaceVersions(name: WorkspacePackageName): Array<[string, string]> {
  const manifest = readManifest(name);
  const all = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  };
  return Object.entries(all).filter(([dependency]) =>
    (workspacePackageNames as string[]).includes(dependency),
  );
}

describe('workspace dependency direction', () => {
  for (const name of workspacePackageNames) {
    it(`${name} package.json uses the expected name and workspace protocol`, () => {
      expect(readManifest(name).name).toBe(name);
      for (const [dependency, version] of declaredWorkspaceVersions(name)) {
        expect(version, `${name} -> ${dependency}`).toBe('workspace:*');
      }
    });

    it(`${name} package.json only declares allowed internal dependencies`, () => {
      const allowed = allowedInternalDependencies[name];
      for (const dependency of declaredInternalDependencies(name)) {
        expect(allowed, `${name} declares ${dependency}`).toContain(dependency);
      }
    });

    it(`${name} source/tests only import allowed internal packages`, () => {
      const allowed = allowedInternalDependencies[name];
      const imports = collectInternalImports(name);
      for (const entry of imports) {
        expect(allowed, `${entry.file} imports ${entry.specifier}`).toContain(entry.target);
      }
      expect(collectTsFiles(path.join(packageDir(name), 'src')).length, `${name} src`).toBeGreaterThan(0);
    });
  }

  it('workflow is the only H2 package allowed to depend on vendored core packages', () => {
    const allowedVendorConsumers: WorkspacePackageName[] = [
      '@cra2/core',
      '@crw2/workflow',
    ];
    for (const name of workspacePackageNames) {
      if (allowedVendorConsumers.includes(name)) continue;
      const imports = collectInternalImports(name).filter((entry) =>
        entry.target.startsWith('@cra2/'),
      );
      expect(imports, `${name} imports vendor directly`).toEqual([]);
      const declared = declaredInternalDependencies(name).filter((dependency) =>
        dependency.startsWith('@cra2/'),
      );
      expect(declared, `${name} declares vendor directly`).toEqual([]);
    }
  });

  it('server never imports web or cli, and web only consumes the workflow protocol DTOs', () => {
    const serverImports = new Set(collectInternalImports('@crw2/server').map((e) => e.target));
    expect([...serverImports].sort()).toEqual(['@crw2/workflow']);

    const webImports = collectInternalImports('@crw2/web');
    for (const entry of webImports) {
      expect(entry.target, `${entry.file} imports ${entry.specifier}`).toBe('@crw2/workflow');
      expect(
        entry.specifier === '@crw2/workflow/protocol' || entry.specifier === '@crw2/workflow',
        `${entry.file} must import protocol DTOs only (got ${entry.specifier})`,
      ).toBe(true);
    }
    expect(declaredInternalDependencies('@crw2/web')).toEqual(['@crw2/workflow']);
  });

  it('cli does not import vendored packages directly', () => {
    const cliImports = collectInternalImports('@crw2/cli').map((entry) => entry.target);
    for (const target of cliImports) {
      expect(['@crw2/server', '@crw2/workflow']).toContain(target);
    }
  });

  it('vendored @cra2/core depends on @cra2/protocol via workspace protocol and never on H2 packages', () => {
    const manifest = readManifest('@cra2/core');
    expect(manifest.dependencies?.['@cra2/protocol']).toBe('workspace:*');
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      expect(name.startsWith('@crw2/')).toBe(false);
    }
  });
});
