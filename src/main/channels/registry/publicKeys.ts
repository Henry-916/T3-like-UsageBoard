/**
 * SPEC 026 §3.1 — built-in Ed25519 root keys for the signed channel registry.
 *
 * `keyId` values are unique and must never be reused. A remote index may only
 * select one of the keys below; it can never introduce or rotate root trust on
 * its own. Rotate by shipping a new key in an app release first, then switching
 * the registry to sign with it.
 *
 * Keys are SPKI PEM, used with `node:crypto` `verify(null, bytes, key, signature)`.
 */
export const PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'v1-2026-12': '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAfi6pYXtVZ7RhwyCMRBBNnJqhA4CO8DWkIMsbdkVwaD8=\n-----END PUBLIC KEY-----\n'
})
