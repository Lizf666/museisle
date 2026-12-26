/**
 * Public facade re-exporting proxy health probes, CN-leak detection, error formatting,
 * and pre-launch egress verification.
 *
 * Responsibility: aggregate proxy health-check entrypoints without circular dependencies
 * Features: proxy health probe, CN-leak detection, anti-chain-ban egress check
 * Depends on: probeErrors, cnLeakProbe, proxyProbe, egressVerification
 */

export {
  INSTAGRAM_CN_LEAK_UA,
  INSTAGRAM_CN_LEAK_URL,
  parseInstagramCountryCode,
  probeInstagramCnLeak,
  type InstagramCnLeakProbeOptions
} from './cnLeakProbe'
export {
  verifyAccountEgress,
  type AccountEgressVerification,
  type VerifyAccountEgressParams
} from './egressVerification'
export { formatProxyProbeError } from './probeErrors'
export {
  checkProxyReachable,
  clearDirectExitIpCache,
  getDirectExitIp,
  isLoopbackProxyUrl,
  NODE_CONNECT_TIMEOUT_MS,
  parseCloudflareTrace,
  parseJsonIpResponse,
  probeProxyUrl,
  runWithConcurrency,
  suggestGeoProfileForCountry,
  type GeoProfileSuggestion,
  type ProxyProbeOptions,
  type ProxyReachabilityOptions
} from './proxyProbe'
