import { QzoneCancelledError, QzoneValidationError } from '../errors.js'

interface QueuedWrite {
    run(): Promise<void>
    cancel(): void
}

export class WriteQueue {
    readonly #pending = new Set<QueuedWrite>()
    #active: Promise<void> | null = null
    #closed = false

    get closed(): boolean {
        return this.#closed
    }

    get busy(): boolean {
        return this.#active !== null
    }

    run<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
        if (this.#closed) return Promise.reject(clientClosedError())
        if (signal?.aborted) return Promise.reject(writeCancelled())

        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                if (this.#pending.delete(queued)) reject(writeCancelled())
            }
            const queued: QueuedWrite = {
                run: async () => {
                    try {
                        signal?.removeEventListener('abort', onAbort)
                        if (signal?.aborted) throw writeCancelled()
                        resolve(await run())
                    } catch (error) {
                        reject(error)
                    } finally {
                        this.#startNext()
                    }
                },
                cancel: () => {
                    signal?.removeEventListener('abort', onAbort)
                    reject(
                        new QzoneCancelledError(
                            '客户端关闭，排队中的写操作已取消',
                            {
                                context: { operation: 'client.close' }
                            }
                        )
                    )
                }
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            this.#pending.add(queued)
            if (!this.#active) this.#startNext()
        })
    }

    close(): Promise<void> {
        this.#closed = true
        for (const queued of this.#pending) queued.cancel()
        this.#pending.clear()
        return this.#active ?? Promise.resolve()
    }

    #startNext(): void {
        const next = this.#pending.values().next().value
        if (next) this.#pending.delete(next)
        this.#active = next ? Promise.resolve().then(next.run) : null
    }
}

export function writeCancelled(): QzoneCancelledError {
    return new QzoneCancelledError('写操作在开始前已取消', {
        context: { operation: 'write.queue' }
    })
}

export function clientClosedError(): QzoneValidationError {
    return new QzoneValidationError('QzoneClient 已关闭', {
        context: { operation: 'client.closed' }
    })
}
