/// <reference types="vite/client" />

declare const __CARTO_PROXY_ENABLED__: boolean;

interface ImportMetaEnv {
  readonly [key: string]: string | undefined;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
