// Installs, where missing, the APIs the CCDP's documents and workers use beyond their target:
// Safari/iOS 16.4, Chrome 100 and Firefox 100. The CCDP build imports this module into every
// module using one (build/bundle.ts). Delete the whole file once the target reaches Safari 17.4.

const promiseApi = Promise as unknown as { withResolvers?: unknown }
promiseApi.withResolvers ??= () => {
  let resolve!: (value: unknown) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const abortSignalApi = AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }
abortSignalApi.any ??= (signals) => {
  const controller = new AbortController()
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    // Aborting the result removes every listener.
    signal.addEventListener('abort', () => controller.abort(signal.reason), {
      signal: controller.signal,
    })
  }
  return controller.signal
}

const responseApi = Response as unknown as {
  json?: (data: unknown, init?: ResponseInit) => Response
}
responseApi.json ??= (data, init) => {
  const headers = new Headers(init?.headers)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(data), { ...init, headers })
}

// A module, so its bindings stay out of the global scope.
export {}
