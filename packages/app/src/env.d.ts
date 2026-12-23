interface ImportMetaEnv {
  readonly VITE_OPENCODE_SERVER_MODE?: "none" | "origin"
  readonly VITE_OPENCODE_SERVER_HOST: string
  readonly VITE_OPENCODE_SERVER_PORT: string
  readonly VITE_OPENCODE_CHANNEL?: "local" | "dev" | "beta" | "prod"
  /** The release of the CLI whose server embeds this build. Absent in the hosted web app. */
  readonly VITE_OPENCODE_VERSION?: string

  readonly VITE_SENTRY_DSN?: string
  readonly VITE_SENTRY_ENVIRONMENT?: string
  readonly VITE_SENTRY_RELEASE?: string

  /** GRAFT-signed sponsor manifest URL (https, or http on loopback). Empty disables sponsor cards. */
  readonly VITE_OLIVIACODE_SPONSOR_MANIFEST_URL?: string
  /** Ed25519 public key pinning the manifest: base64 SPKI (44 bytes DER) or PEM SPKI. */
  readonly VITE_OLIVIACODE_SPONSOR_PUBLIC_KEY?: string
  /** Optional aggregate impression/click POST endpoint; invalid or empty disables reporting. */
  readonly VITE_OLIVIACODE_SPONSOR_EVENTS_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare module "*.png" {
  const src: string
  export default src
}

declare module "*.mp4" {
  const src: string
  export default src
}

declare module "*.wasm?url" {
  const src: string
  export default src
}

export declare module "solid-js" {
  namespace JSX {
    interface Directives {
      sortable: true
    }

    // The Element Timing attribute, which Solid's DOM types do not list.
    interface ImgHTMLAttributes<T> {
      elementtiming?: string
    }
  }
}
