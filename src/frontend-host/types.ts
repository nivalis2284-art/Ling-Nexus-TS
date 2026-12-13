import type { Channel } from '../core/types.js';

export type FrontendPlatform = 'desktop' | 'android';

export const BUILTIN_FRONTEND_ID = 'builtin:default';
export const FRONTEND_API_VERSION = 1;
export const FRONTEND_ZIP_LIMIT = 18 * 1024 * 1024;

export interface FrontendPack {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  entry: string;
  styles?: string[];
  apiVersion: 1;
  platforms: FrontendPlatform[];
}

export const builtinFrontend: FrontendPack = {
  id: BUILTIN_FRONTEND_ID,
  name: 'Nexus 默认界面',
  version: '1.0.0',
  description: 'Nexus 内置工作台',
  author: 'Nexus',
  entry: 'entry.js',
  styles: ['style.css'],
  apiVersion: FRONTEND_API_VERSION,
  platforms: ['desktop', 'android'],
};

export interface FrontendList {
  packs: FrontendPack[];
  selected: string;
  forcedDefault?: boolean;
}

export interface FrontendHost {
  readonly channel: Channel;
  readonly platform: FrontendPlatform;
  readonly pack: Readonly<FrontendPack>;
  readonly safeMode: boolean;
  reloadFrontend(): void;
  useDefaultFrontend(): Promise<void>;
}

export type MountFrontend = (
  container: HTMLElement, host: FrontendHost,
) => void | (() => void) | Promise<void | (() => void)>;
