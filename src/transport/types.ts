import type { QzoneError } from '../errors.js'
import type { QzoneId } from '../types.js'

export interface TransportEndpoint {
    readonly id: string
    readonly method: 'GET' | 'POST'
    readonly url: string
    readonly tokenAccountId?: QzoneId
    readonly referer: string
    readonly userAgent?: string
    readonly origin?: string
    /** 点赞端点只跟随指定路径，其他合法 QQ 跳转视为已受理。 */
    readonly redirectFollowPath?: string
}

export type TransportParameters = Readonly<
    Record<string, string | number | null | undefined>
>

export interface TransportRequestOptions {
    readonly query?: TransportParameters
    readonly body?: string | FormData
    readonly form?: TransportParameters
    readonly headers?: Readonly<Record<string, string>>
    readonly signal?: AbortSignal
    readonly suppressFailureLog?: (error: QzoneError) => boolean
}

export interface TransportResponse {
    readonly status: number
    readonly headers: Headers
    readonly text: string
}
