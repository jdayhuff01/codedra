// Frontend apps (spec §4e step 1): folders whose package.json depends on React or React Native.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export type NavigationLibrary = 'react-navigation' | 'react-router' | 'expo-router' | 'next';

export interface FrontendApp {
  /** Folder relative to the workspace root ('' for the root itself). */
  folder: string;
  platform: 'react' | 'react-native';
  navigation: NavigationLibrary | null;
}

/** Navigation libraries whose screens FlowMap reads. Others fall back to suggested screens. */
export const SUPPORTED_NAVIGATION: readonly NavigationLibrary[] = ['react-navigation', 'react-router'];

export async function detectFrontendApps(root: string, manifests: readonly string[]): Promise<FrontendApp[]> {
  const apps: FrontendApp[] = [];
  for (const manifest of manifests) {
    if (path.posix.basename(manifest).toLowerCase() !== 'package.json') continue;
    let deps: string[];
    try {
      deps = dependencies(await fs.readFile(path.join(root, manifest), 'utf8'));
    } catch {
      continue;
    }
    const has = (name: string) => deps.includes(name);
    const platform = has('react-native') ? 'react-native' : has('react') || has('react-dom') ? 'react' : null;
    if (!platform) continue;
    const navigation: NavigationLibrary | null = deps.some((d) => d.startsWith('@react-navigation/'))
      ? 'react-navigation'
      : has('react-router') || has('react-router-dom')
        ? 'react-router'
        : has('expo-router')
          ? 'expo-router'
          : has('next')
            ? 'next'
            : null;
    const folder = path.posix.dirname(manifest);
    apps.push({ folder: folder === '.' ? '' : folder, platform, navigation });
  }
  return apps.sort((a, b) => a.folder.localeCompare(b.folder));
}

/** The app a file belongs to: the deepest app folder that contains it. */
export function appOf(apps: readonly FrontendApp[], filePath: string): FrontendApp | null {
  let best: FrontendApp | null = null;
  for (const app of apps) {
    if (app.folder && !filePath.startsWith(`${app.folder}/`)) continue;
    if (!best || app.folder.length > best.folder.length) best = app;
  }
  return best;
}

export function appKey(app: FrontendApp): string {
  return `app:${app.folder || '.'}`;
}

function dependencies(text: string): string[] {
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const names: string[] = [];
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[key];
      if (deps && typeof deps === 'object') names.push(...Object.keys(deps));
    }
    return names;
  } catch {
    return [];
  }
}
