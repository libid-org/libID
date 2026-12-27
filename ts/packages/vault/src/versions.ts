// Every part Vault stores names its own version, so that old and new parts can lie next to each other
// and a new build can replace them one by one. Whatever changes about a part, even one more field,
// raises the version of that part; its parser then goes on reading the older ones. A build that meets
// a newer version says `incompatible`.

export const HEADER_VERSION = 1
export const UNLOCK_METHOD_VERSION = 1
export const KEY_VERSION = 1
