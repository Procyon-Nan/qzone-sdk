import {
    QzoneCancelledError,
    QzoneError,
    QzoneRequestError,
    QzoneValidationError
} from '../errors.js'
import type { SessionState } from '../session/session.js'
import type { QzoneLogEvent, QzoneLogger } from '../types.js'
import {
    AttemptFailure,
    delay,
    throwIfAborted,
    withRequestTimeout
} from './abort.js'
import { isRedirectStatus, redirectTarget } from './redirect.js'
import { buildRequest, buildUrl } from './request.js'
import { assertHttpSuccess, parseResponseData } from './response.js'
import { parseSetCookieHeaders } from './set-cookie.js'
import type {
    TransportEndpoint,
    TransportRequestOptions,
    TransportResponse
} from './types.js'

interface FetchTransportOptions {
    readonly session: SessionState
    readonly fetch?: typeof globalThis.fetch
    readonly logger?: QzoneLogger
    readonly timeoutMs?: number
}

export class UncertainTransportError extends QzoneRequestError {}

export class FetchTransport {
    readonly #session: SessionState
    readonly #fetch: typeof globalThis.fetch
    readonly #logger?: QzoneLogger
    readonly #timeoutMs: number

    constructor(options: FetchTransportOptions) {
        this.#session = options.session
        this.#fetch = options.fetch ?? globalThis.fetch
        this.#logger = options.logger
        this.#timeoutMs = options.timeoutMs ?? 15_000
        if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs <= 0) {
            throw new QzoneValidationError('请求超时时间必须是正整数')
        }
    }

    async request(
        endpoint: TransportEndpoint,
        options: TransportRequestOptions = {}
    ): Promise<TransportResponse> {
        for (let retryCount = 0; ; retryCount++) {
            throwIfAborted(options.signal, endpoint.id)
            const url = buildUrl(endpoint, options.query, this.#session)
            const retryable = endpoint.method === 'GET' && retryCount < 2
            const startedAt = Date.now()
            const event = { endpoint: endpoint.id, retryCount }
            this.#log({ level: 'debug', phase: 'request.start', ...event })

            let statusCode: number | undefined
            try {
                const response = await this.#send(endpoint, url, options)
                if (!retryable || response.status < 500) {
                    assertHttpSuccess(endpoint.id, response)
                    this.#log({
                        level: 'info',
                        phase: 'request.complete',
                        ...event,
                        durationMs: Date.now() - startedAt,
                        statusCode: response.status
                    })
                    return response
                }
                statusCode = response.status
            } catch (error) {
                if (
                    !retryable ||
                    !(error instanceof AttemptFailure) ||
                    error.kind === 'cancelled'
                ) {
                    const failure = requestError(endpoint, error, retryCount)
                    if (!options.suppressFailureLog?.(failure)) {
                        this.#log({
                            level: 'error',
                            phase: 'request.error',
                            ...event,
                            durationMs: Date.now() - startedAt,
                            statusCode: failure.context?.statusCode,
                            errorCode: failure.code
                        })
                    }
                    throw failure
                }
            }
            this.#log({
                level: 'warn',
                phase: 'request.retry',
                endpoint: endpoint.id,
                retryCount: retryCount + 1,
                statusCode
            })
            await delay(100 * 2 ** retryCount, options.signal)
        }
    }

    async requestData(
        endpoint: TransportEndpoint,
        options?: TransportRequestOptions
    ): Promise<unknown> {
        const response = await this.request(endpoint, options)
        return parseResponseData(response.text, endpoint.id)
    }

    logReadFallback(
        endpoint: string,
        fallbackEndpoint: string,
        error: QzoneError
    ): void {
        this.#log({
            level: 'info',
            phase: 'read.fallback',
            endpoint,
            fallbackEndpoint,
            statusCode: error.context?.statusCode,
            errorCode: error.code
        })
    }

    async #send(
        endpoint: TransportEndpoint,
        initial: URL,
        options: TransportRequestOptions
    ): Promise<TransportResponse> {
        let url = initial
        for (let redirects = 0; ; redirects++) {
            throwIfAborted(options.signal, endpoint.id)
            const request = buildRequest(endpoint, options, this.#session)
            const response = await withRequestTimeout(
                options.signal,
                this.#timeoutMs,
                async (signal) => {
                    const result = await this.#fetch(url, {
                        ...request,
                        signal
                    })
                    signal.throwIfAborted()
                    return {
                        status: result.status,
                        headers: result.headers,
                        text: await result.text()
                    }
                }
            )
            const updates = parseSetCookieHeaders(response.headers)
            if (updates.size) {
                try {
                    await this.#session.mergeCookieUpdates(updates)
                } catch (cause) {
                    if (endpoint.method === 'GET') throw cause
                    throw new UncertainTransportError(
                        '写请求已响应，但 Session 持久化失败',
                        {
                            cause,
                            context: { endpoint: endpoint.id }
                        }
                    )
                }
            }

            if (!isRedirectStatus(response.status)) return response
            const target = redirectTarget(
                endpoint,
                response,
                url,
                redirects,
                this.#session.accountId
            )
            if (!target) return response
            for (const [key, value] of initial.searchParams) {
                if (!target.searchParams.has(key))
                    target.searchParams.set(key, value)
            }
            url = target
        }
    }

    #log(event: QzoneLogEvent): void {
        try {
            this.#logger?.(Object.freeze(event))
        } catch {
            // 日志回调失败不能改变请求结果。
        }
    }
}

function requestError(
    endpoint: TransportEndpoint,
    error: unknown,
    retryCount: number
): QzoneError {
    if (error instanceof QzoneError) return error
    const context = { endpoint: endpoint.id, retryCount }
    if (!(error instanceof AttemptFailure)) {
        return new QzoneRequestError('QQ 空间请求失败', {
            cause: error,
            context
        })
    }
    const options = { cause: error.cause, context }
    if (endpoint.method === 'POST') {
        return new UncertainTransportError('写请求结果无法确认', options)
    }
    if (error.kind === 'cancelled') {
        return new QzoneCancelledError('Qzone operation was cancelled', options)
    }
    return new QzoneRequestError(
        error.kind === 'timeout' ? 'QQ 空间请求超时' : 'QQ 空间网络请求失败',
        options
    )
}
