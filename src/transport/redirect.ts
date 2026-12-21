import { QzoneAuthError, QzoneRequestError } from '../errors.js'
import { isQqHttpsUrl } from './request.js'
import type { TransportEndpoint, TransportResponse } from './types.js'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export function isRedirectStatus(status: number): boolean {
    return REDIRECT_STATUSES.has(status)
}

export function redirectTarget(
    endpoint: TransportEndpoint,
    response: TransportResponse,
    current: URL,
    redirects: number,
    accountId: string | null
): URL | undefined {
    const context = { endpoint: endpoint.id, statusCode: response.status }
    const location = response.headers.get('location')
    if (!location)
        throw new QzoneRequestError('QQ 空间重定向缺少 Location', { context })
    let target: URL
    try {
        target = new URL(location, current)
    } catch (cause) {
        throw new QzoneRequestError('QQ 空间重定向地址无效', { cause, context })
    }

    if (target.hostname.includes('ptlogin')) {
        throw new QzoneAuthError('QQ 空间登录态已失效', { context })
    }
    const path = endpoint.redirectFollowPath
    if (
        !isQqHttpsUrl(target) ||
        redirects >= 3 ||
        (endpoint.method === 'POST' && !path)
    ) {
        throw new QzoneRequestError('QQ 空间接口返回不允许的重定向', {
            context
        })
    }
    if (path) return target.pathname.startsWith(path) ? target : undefined

    if (target.hostname === 'user.qzone.qq.com') {
        const home = target.pathname.replace(/\/+$/u, '')
        if (!home || home === `/${accountId}`) {
            throw new QzoneRequestError('QQ 空间接口跳转到异常主页', {
                context
            })
        }
    }
    return target
}
