import { decodeHtmlEntities } from './html.js'
import { firstValue, type ProtocolRecord, toBoolean, toText } from './value.js'

export const ATTACHMENT_SOURCE_KEYS = [
    'download_url',
    'downloadUrl',
    'play_url',
    'playUrl',
    'video_url',
    'videoUrl',
    'audio_url',
    'audioUrl',
    'media_url',
    'mediaUrl',
    'file_url',
    'fileUrl',
    'source'
] as const

function decodeRemoteUrl(source: string): string {
    return decodeHtmlEntities(source).replaceAll('\\/', '/')
}

export function normalizeRemoteUrl(value: unknown): string {
    return normalizeUrl(decodeRemoteUrl(toText(value)))
}

export function normalizeUrl(value: unknown): string {
    let source = toText(value).trim()
    if (!source) return ''
    if (source.startsWith('//')) {
        source = `https:${source}`
    }
    try {
        const url = new URL(source)
        return url.protocol === 'http:' || url.protocol === 'https:'
            ? source
            : ''
    } catch {
        return ''
    }
}

export function isVideoFile(name: string): boolean {
    return /\.(?:mp4|m4v|mov|webm|m3u8)$/iu.test(name)
}

export function mediaKind(
    record: ProtocolRecord,
    name?: string,
    mixedUrl?: string
): 'image' | 'video' | 'audio' | 'file' {
    const raw = toText(firstValue(record, ['kind', 'type', 'media_type']))
        .trim()
        .toLowerCase()
    const mime = toText(
        firstValue(record, ['mime_type', 'content_type', 'mime'])
    ).toLowerCase()
    if (
        toBoolean(firstValue(record, ['is_video', 'isVideo'])) ||
        ['video', 'movie'].includes(raw) ||
        mime.startsWith('video/')
    ) {
        return 'video'
    }
    if (
        ['audio', 'music', 'record', 'voice'].includes(raw) ||
        mime.startsWith('audio/')
    ) {
        return 'audio'
    }
    const file =
        raw === 'file' ||
        raw === 'attachment' ||
        mime.startsWith('application/')
    // 图片容器只按显式类型排除附件，附件容器还要判断文件名。
    if (name === undefined) return file ? 'file' : 'image'
    if (['image', 'photo', 'picture', 'pic'].includes(raw)) {
        return 'image'
    }
    if (mixedUrl && !/\.\w+$/u.test(name)) name = new URL(mixedUrl).pathname
    if (isVideoFile(name)) return 'video'
    if (/\.(?:mp3|m4a|aac|wav|ogg|flac)$/iu.test(name)) {
        return 'audio'
    }
    if (file) return 'file'
    const photo =
        record.photourl ||
        (mixedUrl &&
            (mime.startsWith('image/') ||
                /\.(?:jpe?g|png|gif|bmp|webp)$/iu.test(name)))
    return photo && !firstValue(record, ATTACHMENT_SOURCE_KEYS)
        ? 'image'
        : 'file'
}

export function mediaName(record: ProtocolRecord, source: string): string {
    const explicit = toText(
        firstValue(record, [
            'name',
            'filename',
            'file_name',
            'fileName',
            'title'
        ])
    ).trim()
    return explicit || new URL(source).pathname.split('/').at(-1)!
}

export function photoIdentity(record: ProtocolRecord): string {
    const picId = toText(firstValue(record, ['pic_id', 'picId'])).trim()
    if (/^https?:/u.test(picId)) {
        return imageSourceKey(picId)
    }
    const album = toText(firstValue(record, ['albumid', 'albumId'])).trim()
    let location = toText(
        firstValue(record, ['lloc', 'realLloc', 'picid', 'picId'])
    ).trim()
    if (!location && picId) {
        location = picId.split(',').filter(Boolean).at(-1) ?? ''
    }
    return location ? `qzone-photo:${album}:${location}` : ''
}

export function imageSourceKey(source: string): string {
    try {
        const url = new URL(decodeRemoteUrl(source).trim())
        const marker = url.pathname.indexOf('/psc')
        if (marker >= 0) {
            const path = `${url.pathname.slice(marker)}${url.search}`
            const match = /\/psc\?\/(.+?)\/(?:m|b)(?:&|$)/u.exec(path)
            return `qzone-psc:${match?.[1] ?? path.split('&')[0]}`
        }
        return url.toString()
    } catch {
        return source
    }
}

export function isVideoPlayer(source: string): boolean {
    const url = new URL(source)
    return (
        /\.swf$/iu.test(url.pathname) ||
        /(?:^|\/)qzvideo(?:\/|$)/iu.test(url.pathname) ||
        (url.hostname === 'v.qq.com' &&
            /^\/(?:x|page|iframe)\//u.test(url.pathname))
    )
}

export function videoPlayerId(source: string): string {
    const url = new URL(source)
    if (url.hostname === 'cache.tv.qq.com' && /\.swf$/iu.test(url.pathname))
        return url.searchParams.get('v') ?? ''
    if (url.hostname === 'user.qzone.qq.com')
        return /\/qzvideo\/([^/]+)$/u.exec(url.pathname)?.[1] ?? ''
    return ''
}
