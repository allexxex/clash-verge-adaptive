import { delayProxyByName } from 'tauri-plugin-mihomo-api'

import { classifyDelay } from '@/utils/delay'

export type ProbeResult =
  | { state: 'measured'; delay: number }
  | { state: 'testing' | 'timeout' | 'error' }

export async function measureNode(
  name: string,
  url: string,
  timeout: number,
): Promise<ProbeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const started = Date.now()
  try {
    const { delay } = await Promise.race([
      delayProxyByName(name, url, timeout),
      new Promise<{ delay: number }>((resolve) => {
        timer = setTimeout(() => resolve({ delay: 0 }), timeout)
      }),
    ])
    const state = classifyDelay(delay, timeout)
    if (state === 'measured') return { state, delay }
    return { state: state === 'timeout' ? 'timeout' : 'error' }
  } catch (error) {
    const timedOut =
      Date.now() - started >= timeout ||
      /timed? ?out|deadline exceeded|超时/i.test(String(error))
    return { state: timedOut ? 'timeout' : 'error' }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeNodes(
  names: string[],
  url: string,
  timeout: number,
  signal: AbortSignal,
  update: (node: string, result: ProbeResult) => void,
) {
  let index = 0
  const worker = async () => {
    while (!signal.aborted && index < names.length) {
      const node = names[index++]
      update(node, { state: 'testing' })
      const result = await measureNode(node, url, timeout)
      if (!signal.aborted) update(node, result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, names.length) }, worker))
}
