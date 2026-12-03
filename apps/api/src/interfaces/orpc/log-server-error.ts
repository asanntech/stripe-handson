import { mapEventIterator } from '@orpc/client'
import { logServerError } from '@/interfaces/log-server-error'

const isAsyncIterator = (value: unknown): value is AsyncIterator<unknown> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value

// RPCHandler の clientInterceptors に登録する。ハンドラーが値を返すまでの例外に加え、
// イベントイテレータ（ストリーミング）を返す procedure では、返したあとにストリームの中で起きた例外も拾う
export const logServerErrorInterceptor = async ({
  next,
  path,
}: {
  next: () => Promise<unknown>
  path: readonly string[]
}): Promise<unknown> => {
  try {
    const output = await next()
    if (!isAsyncIterator(output)) return output
    return mapEventIterator(output, {
      value: async (value) => value,
      error: async (error) => {
        logServerError(error, path)
        return error
      },
    })
  } catch (error) {
    logServerError(error, path)
    throw error
  }
}
