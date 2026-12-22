/**
 * When this document's entry ran and where its load waited, on the document's own clock: a Service
 * Worker (0 when none was involved), request start, first and last response bytes, and DOM
 * interactive.
 */
export function loadTiming(entered: number): Record<string, number> {
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  return {
    // Navigation to entry execution includes document and module loading.
    'document-startup-ms': entered,
    ...(navigation && {
      'navigation-worker-ms': navigation.workerStart,
      'navigation-fetch-ms': navigation.fetchStart,
      'navigation-response-ms': navigation.responseStart,
      ...(Number.isFinite(navigation.responseEnd) && {
        'navigation-response-end-ms': navigation.responseEnd,
      }),
      ...(Number.isFinite(navigation.domInteractive) && {
        'navigation-dom-interactive-ms': navigation.domInteractive,
      }),
    }),
  }
}
