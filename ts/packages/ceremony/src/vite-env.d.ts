declare module 'virtual:ceremony-assets' {
  export const requestsByProfile: Record<
    string,
    readonly import('./assets/index.js').AssetRequest[]
  >
  export const allowedRequests: readonly import('./assets/index.js').AssetRequest[]
  export const urls: Record<string, string>
  export const documents: Record<string, { body: string; headers: Record<string, string> }>
}

declare module 'virtual:ceremony-worker' {
  export const rootWorkerUrl: string
}
