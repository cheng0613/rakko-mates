declare module 'virtual:rakko-standalone-module' {
  import type { StandaloneModuleEntry } from './standalone.config.js';
  export const standaloneModule: StandaloneModuleEntry;
}

declare const __RAKKO_STANDALONE_MODULE__: string;
