export function isStatisticsLoverNativeShell() {
  if (typeof window === 'undefined') return false
  return 'StatisticsLoverNative' in window
}
