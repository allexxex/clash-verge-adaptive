import { fetchCacheData, useQuery } from '@/services/query-client'
import { checkForUpdate } from '@/services/update'

import { useVerge } from './use-verge'

const UPDATE_KEY = ['checkUpdate']

export const useAutomaticUpdateCheck = () => {
  const { verge } = useVerge()
  const { data } = useQuery({
    queryKey: UPDATE_KEY,
    // SWR stops polling a failed query. Only the background check is silent.
    queryFn: () => checkForUpdate().catch(() => null),
    enabled: verge?.auto_check_update === true,
    retry: false,
    refetchInterval: 24 * 60 * 60 * 1000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  return data
}

// A background refresh must never swap the version in a confirmation dialog.
export const useManualUpdateCheck = () =>
  useQuery({
    queryKey: ['manualCheckUpdate'],
    queryFn: () => fetchCacheData(UPDATE_KEY, checkForUpdate),
    retry: false,
    staleTime: 0,
    revalidateOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
