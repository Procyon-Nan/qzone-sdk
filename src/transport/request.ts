import { QzoneAuthError, QzoneValidationError } from '../errors.js'
import type { SessionState } from '../session/session.js'
import type {
    TransportEndpoint,
    TransportParameters,
    TransportRequestOptions
} from './types.js'

const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/122.0.0.0 Safari/537.36'

export function isQqHttpsUrl(url: URL): boolean {
    return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        (url.hostname === 'qq.com' || url.hostname.endsWith('.qq.com'))
    )
}

export function buildUrl(
    endpoint: TransportEndpoint,
    query: TransportRequestOptions['query'],
    session: SessionState,
    redirect?: URL
): URL {
    const url = redirect ?? new URL(endpoint.url)
    if (!redirect && !isQqHttpsUrl(url)) {
        throw new QzoneValidationError(
            'Transport endpoint 必须使用 QQ HTTPS 域名'
        )
    }
    if (!session.accountId) throw new QzoneAuthError('QQ 空间请求缺少 Session')
    const params = url.searchParams
    if (query) appendParameters(params, query)
    if (!params.has('g_tk')) {
        const gtk = session.gtk
        if (!gtk) throw new QzoneAuthError('Cookie 无法计算 g_tk')
        params.set('g_tk', String(gtk))
    }
    if (endpoint.tokenAccountId && !params.has('qzonetoken')) {
        const token = session.getToken(endpoint.tokenAccountId)
        if (!token) throw new QzoneAuthError('QQ 空间请求缺少 qzonetoken')
        params.set('qzonetoken', token)
    }
    return url
}

export function buildRequest(
    endpoint: TransportEndpoint,
    options: TransportRequestOptions,
    session: SessionState
): RequestInit {
    const headers = new Headers(options.headers)
    headers.set('user-agent', endpoint.userAgent ?? DEFAULT_USER_AGENT)
    headers.set('cookie', session.cookieHeader)
    headers.set('referer', endpoint.referer)
    if (endpoint.origin) headers.set('origin', endpoint.origin)
    let body: BodyInit | undefined = options.body
    if (options.form) {
        headers.set(
            'content-type',
            'application/x-www-form-urlencoded;charset=UTF-8'
        )
        body = appendParameters(new URLSearchParams(), options.form)
    }
    return { method: endpoint.method, headers, body, redirect: 'manual' }
}

function appendParameters(
    target: URLSearchParams,
    values: TransportParameters
): URLSearchParams {
    const preserve = target.size > 0
    for (const [key, value] of Object.entries(values)) {
        if (value != null && !(preserve && target.has(key)))
            target.append(key, String(value))
    }
    return target
}
