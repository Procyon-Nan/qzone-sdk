import {
    QzoneAuthError,
    QzoneParseError,
    QzonePermissionError,
    QzoneRateLimitError,
    QzoneRequestError
} from '../errors.js'
import { isRedirectStatus } from './redirect.js'
import type { TransportResponse } from './types.js'
import { parseJavaScriptLiteral } from '../internal/literal.js'

const JSONP_PATTERN =
    /^(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*\s*\(\s*([\s\S]*)\s*\)\s*;?$/u
const MAX_DIAGNOSTIC_LENGTH = 200

export function assertHttpSuccess(
    endpoint: string,
    { status, text }: TransportResponse
): void {
    if (status < 300 || isRedirectStatus(status)) return
    const context = {
        endpoint,
        statusCode: status,
        responseSnippet: createDiagnosticSnippet(text)
    }
    if (status === 401)
        throw new QzoneAuthError('QQ 空间登录态已失效', { context })
    if (status === 403)
        throw new QzonePermissionError('QQ 空间拒绝访问', { context })
    if (status === 429)
        throw new QzoneRateLimitError('QQ 空间请求过于频繁', { context })
    throw new QzoneRequestError(`QQ 空间请求返回 HTTP ${status}`, { context })
}

export function parseResponseData(text: string, endpoint?: string): unknown {
    const normalized = text.trim()
    if (!normalized) {
        return {}
    }

    const jsonp = JSONP_PATTERN.exec(normalized)
    const json = jsonp?.[1] ?? normalized

    try {
        return JSON.parse(json)
    } catch {
        try {
            return parseJavaScriptLiteral(json)
        } catch (cause) {
            throw new QzoneParseError('QQ 空间响应不是有效的 JSON 或 JSONP', {
                cause,
                context: {
                    endpoint,
                    responseSnippet: createDiagnosticSnippet(normalized)
                }
            })
        }
    }
}

export function createDiagnosticSnippet(text: string): string {
    const snippet = text.slice(0, MAX_DIAGNOSTIC_LENGTH)
    return /\b(p_skey|skey2?|pskey|qzonetoken|g_tk|gtk|bkn|csrf_token|cookie)\b["']?\s*[:=]/iu.test(
        snippet
    )
        ? '[REDACTED]'
        : snippet
}
