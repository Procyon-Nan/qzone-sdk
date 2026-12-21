export function parseSetCookieHeaders(
    headers: Headers
): Map<string, string | null> {
    const rawValues =
        headers.getSetCookie?.() ??
        headers.get('set-cookie')?.split(/,(?=\s*[^\s,;=]+=)/u) ??
        []
    const updates = new Map<string, string | null>()

    for (const raw of rawValues) {
        const attributes = raw.split(';')
        const pair = attributes.shift()!
        const separator = pair.indexOf('=')
        if (separator <= 0) continue
        const key = pair.slice(0, separator).trim()
        const value = pair.slice(separator + 1).trim()
        if (key)
            updates.set(
                key,
                !value || attributes.some(isExpiredAttribute) ? null : value
            )
    }
    return updates
}

function isExpiredAttribute(attribute: string): boolean {
    const normalized = attribute.trim().toLowerCase()
    if (normalized === 'max-age=0') {
        return true
    }
    if (!normalized.startsWith('expires=')) {
        return false
    }
    return Date.parse(normalized.slice('expires='.length)) <= Date.now()
}
