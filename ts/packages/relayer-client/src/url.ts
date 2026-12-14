/// `path` appended to `base`'s own path; `base`'s query and fragment stay.
export function under(base: string, path: string): URL {
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`
  return url
}
