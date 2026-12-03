import { useCallback, useSyncExternalStore } from 'react'
import { sdk } from './api'

export function useStoryLocale() {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  return useCallback((zh: string, en: string) => locale === 'en' ? en : zh, [locale])
}
