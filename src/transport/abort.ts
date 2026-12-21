import { QzoneCancelledError } from '../errors.js'

export type AttemptFailureKind = 'cancelled' | 'timeout' | 'network'

export class AttemptFailure extends Error {
    constructor(
        readonly kind: AttemptFailureKind,
        readonly cause: unknown
    ) {
        super(kind)
    }
}

export async function withRequestTimeout<T>(
    caller: AbortSignal | undefined,
    timeoutMs: number,
    run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
    const timeout = new AbortController()
    const signal = caller
        ? AbortSignal.any([caller, timeout.signal])
        : timeout.signal
    const timer = setTimeout(
        () =>
            timeout.abort(
                new DOMException('Request timed out', 'TimeoutError')
            ),
        timeoutMs
    )
    // 注入的 fetch 或响应流可以忽略 signal，超时仍须结束本次等待。
    let onAbort: () => void
    const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
        return await Promise.race([run(signal), aborted])
    } catch (cause) {
        const kind = caller?.aborted
            ? 'cancelled'
            : timeout.signal.aborted
              ? 'timeout'
              : 'network'
        throw new AttemptFailure(kind, cause)
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort!)
    }
}

export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    await new Promise<void>((resolve, reject) => {
        const finish = (): void => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }
        const onAbort = (): void => {
            clearTimeout(timer)
            reject(new QzoneCancelledError())
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(finish, ms)
    })
}

export function throwIfAborted(signal?: AbortSignal, endpoint?: string): void {
    if (signal?.aborted) {
        throw new QzoneCancelledError('Qzone operation was cancelled', {
            context: { endpoint }
        })
    }
}
