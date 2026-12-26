import type { QzoneMedia } from '../types.js'
import { extractHtmlAttribute } from './html.js'
import {
    ATTACHMENT_SOURCE_KEYS,
    isVideoFile,
    isVideoPlayer,
    videoPlayerId,
    mediaKind,
    mediaName,
    imageSourceKey,
    normalizeRemoteUrl,
    photoIdentity
} from './media-url.js'
import { extractPostId, resolvePostAuthor } from './post-fields.js'
import {
    asRecord,
    asRecords,
    firstValue,
    type ProtocolRecord,
    toInteger,
    toText
} from './value.js'

const IMAGE_CONTAINERS = [
    'images',
    'image',
    'pics',
    'pic',
    'picdata',
    'picData',
    'cell_pic',
    'cellPic',
    'photos',
    'photo',
    'photoList',
    'photolist',
    'picList',
    'piclist',
    'imageList',
    'imagelist'
] as const
const ATTACHMENT_CONTAINERS = [
    'attachments',
    'attachment',
    'files',
    'file_list',
    'fileList',
    'audio',
    'audios',
    'music',
    'musics',
    'video',
    'cell_video',
    'videos'
] as const
const MIXED_CONTAINERS = ['media', 'medias'] as const
const NESTED_CONTAINERS = [
    'data',
    'feed',
    'entry',
    'original',
    'content',
    'summary',
    'cell',
    'cell_summary',
    'cellSummary'
] as const
const IMAGE_SOURCE_KEYS = [
    'url3',
    'origin_url',
    'originUrl',
    'original_url',
    'originalUrl',
    'largeurl',
    'largeUrl',
    'url2',
    'pic_url',
    'picUrl',
    'photo_url',
    'photoUrl',
    'image_url',
    'imageUrl',
    'url',
    'url1',
    'pre',
    'sloc',
    'smallurl',
    'smallUrl',
    'thumb',
    'thumbnail',
    'cover',
    'coverUrl'
] as const
const VIDEO_SOURCE_KEYS = [...ATTACHMENT_SOURCE_KEYS, 'url3', 'url']
const MEDIA_SOURCE_KEYS = [...ATTACHMENT_SOURCE_KEYS, ...IMAGE_SOURCE_KEYS]
const MARKUP_KEYS = ['html', 'htmlContent', 'contentHtml'] as const

const ATTACHMENT_CHILDREN = new Set<string>(ATTACHMENT_CONTAINERS)
const IMAGE_CHILDREN = new Set<string>([
    ...IMAGE_CONTAINERS,
    ...NESTED_CONTAINERS,
    ...MARKUP_KEYS
])

interface MediaTarget {
    readonly postId: string
    readonly authorId: string
}

export function parseMedia(
    root: ProtocolRecord,
    target: MediaTarget
): readonly QzoneMedia[] {
    const result: QzoneMedia[] = []
    const positions = new Map<string, number>()
    const seenSources = new Set<string>()

    function add(media: QzoneMedia, identity?: string) {
        const source = media.url ? imageSourceKey(media.url) : identity
        const sourceKey = `${media.kind}:${source}`
        const key = identity ? `${media.kind}:${identity}` : sourceKey
        const index = positions.get(key)
        if (index === undefined) {
            if (seenSources.has(sourceKey)) return
            positions.set(key, result.length)
            result.push(Object.freeze(media))
        } else {
            const previous = result[index]!
            if (previous.kind !== 'video' || media.kind !== 'video') return
            if (!previous.url && media.url) {
                result[index] = Object.freeze({ ...previous, ...media })
            } else if (!previous.previewUrl && media.previewUrl) {
                result[index] = Object.freeze({
                    ...previous,
                    previewUrl: media.previewUrl
                })
            }
        }
        seenSources.add(sourceKey)
    }

    // 视频的封面和清晰度变体只属于当前视频，读取后停止向下遍历。
    function collectVideo(record: ProtocolRecord): boolean {
        const info =
            asRecord(record.video_info ?? record.videoInfo) ??
            (toInteger(record.videoflag) ? asRecord(record.videodata) : null)
        let url: string
        if (info) {
            url = playbackSource(info, VIDEO_SOURCE_KEYS)
            if (!url) {
                const alternate = mediaSource(info)
                if (alternate && isVideoFile(new URL(alternate).pathname))
                    url = alternate
            }
        } else if ('videourl' in record || 'videourls' in record) {
            url = playbackSource(record)
        } else if (
            'video_id' in record &&
            ('url3' in record || 'url1' in record || 'pic_url' in record)
        ) {
            url = normalizeRemoteUrl(record.url3)
        } else {
            return false
        }
        const metadata = info ?? record
        const durationMs = toInteger(
            firstValue(metadata, ['video_time', 'duration'])
        )
        const id = toText(
            firstValue(metadata, [
                'vid',
                'sVid',
                'video_id',
                'videoId',
                'videoid'
            ])
        )
        const previewUrl = videoCover(metadata, url, info ? record : null)
        if (!url && !id && !previewUrl) return true
        if (url && isVideoPlayer(url)) {
            if (!id) return true
            const playerId = videoPlayerId(url)
            if (playerId && playerId !== id) return true
            url = ''
        }
        const mp4 =
            url && /\.mp4$/iu.test(new URL(url).pathname)
                ? { name: `${id || 'qzone-video'}.mp4`, mimeType: 'video/mp4' }
                : {}
        add(
            {
                kind: 'video',
                ...(id ? { id } : {}),
                url,
                ...mp4,
                ...(previewUrl ? { previewUrl } : {}),
                ...(durationMs > 0 ? { durationMs } : {})
            },
            id || (url ? undefined : previewUrl)
        )
        return true
    }

    function collectImage(record: ProtocolRecord) {
        const url = imageSource(record)
        if (!url) return
        const width = toInteger(firstValue(record, ['origin_width', 'width']))
        const height = toInteger(
            firstValue(record, ['origin_height', 'height'])
        )
        add(
            {
                kind: 'image',
                url,
                ...(width > 0 ? { width } : {}),
                ...(height > 0 ? { height } : {})
            },
            photoIdentity(record)
        )
    }

    function collectAttachment(record: ProtocolRecord, mixed: boolean) {
        const url = mediaSource(record)
        if (!url) {
            if (mixed && record.photourl) collectImage(record)
            return
        }
        const name = mediaName(record, url)
        const kind = mediaKind(record, name, mixed ? url : undefined)
        if (kind === 'image') {
            if (mixed) collectImage(record)
            return
        }
        if (kind === 'video' && isVideoPlayer(url)) return
        const mimeType = toText(
            firstValue(record, ['mime_type', 'content_type', 'mime'])
        ).trim()
        const size = toInteger(
            firstValue(record, ['size', 'file_size', 'fileSize'])
        )
        const durationMs = toInteger(
            firstValue(record, ['duration_ms', 'duration'])
        )
        add({
            kind,
            url,
            ...(name ? { name } : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(size > 0 ? { size } : {}),
            ...(kind !== 'file' && durationMs > 0 ? { durationMs } : {})
        })
    }

    function walk(
        node: unknown,
        depth: number,
        mode: 'image' | 'attachment' | 'mixed'
    ) {
        if (mode !== 'attachment' && typeof node === 'string') {
            for (const url of extractMarkupImages(node)) {
                if (isPostImage(url)) add({ kind: 'image', url })
            }
            return
        }
        for (const record of asRecords(node)) {
            if (!belongsTo(record, target) || collectVideo(record)) continue
            if (mode === 'image') {
                if (mediaKind(record) !== 'image') continue
                collectImage(record)
            } else {
                collectAttachment(record, mode === 'mixed')
            }
            if (!depth) continue
            for (const [key, child] of Object.entries(record)) {
                if (key === 'media' || key === 'medias')
                    walk(child, depth - 1, 'mixed')
                else if (IMAGE_CHILDREN.has(key))
                    walk(child, depth - 1, 'image')
                else if (ATTACHMENT_CHILDREN.has(key))
                    walk(child, depth - 1, 'attachment')
                else if (
                    child &&
                    typeof child === 'object' &&
                    !['photourl', 'coverurl', 'videodata'].includes(key)
                )
                    walk(child, depth - 1, mode)
            }
        }
    }

    for (const key of IMAGE_CONTAINERS) walk(root[key], 4, 'image')
    for (const key of MIXED_CONTAINERS) walk(root[key], 4, 'mixed')
    for (const key of NESTED_CONTAINERS) walk(root[key], 3, 'image')
    for (const key of MARKUP_KEYS) walk(root[key], 1, 'image')
    for (const key of ATTACHMENT_CONTAINERS) walk(root[key], 4, 'attachment')
    return Object.freeze(result)
}

export function imageSource(record: ProtocolRecord): string {
    const photoUrls = variantTable(record.photourl)
    if (photoUrls) {
        for (const key of [1, 0, 14, 11, 2, 3]) {
            const source = photoVariantUrl(photoUrls[key])
            if (source) {
                return source
            }
        }
    }
    for (const key of IMAGE_SOURCE_KEYS) {
        const source = normalizeRemoteUrl(record[key])
        if (source && isPostImage(source)) {
            return source
        }
    }
    for (const variant of Object.values(photoUrls ?? {})) {
        const source = photoVariantUrl(variant)
        if (source) {
            return source
        }
    }
    return ''
}

function photoVariantUrl(variant: unknown): string {
    const url = normalizeRemoteUrl(asRecord(variant)?.url ?? variant)
    return isPostImage(url) ? url : ''
}

function variantTable(
    value: unknown
): Readonly<Record<number, unknown>> | null {
    return Array.isArray(value) ? value : asRecord(value)
}

function videoCover(
    video: ProtocolRecord,
    playback: string,
    photo: ProtocolRecord | null
): string {
    const variants = Object.values(variantTable(video.coverurl) ?? {})
    const candidates = [
        video.pic_url,
        video.url1,
        ...variants,
        photo && imageSource(photo)
    ]
    for (const candidate of candidates) {
        const url = photoVariantUrl(candidate)
        if (!url || url === playback) continue
        if (!isVideoFile(new URL(url).pathname) && !isVideoPlayer(url))
            return url
    }
    return ''
}

function playbackSource(
    record: ProtocolRecord,
    keys: readonly string[] = []
): string {
    const candidates = [
        ...keys.map((key) => record[key]),
        record.videourl,
        ...Object.values(variantTable(record.videourls) ?? {}).map(
            (v) => asRecord(v)?.url
        ),
        record.actionurl
    ]
    let player = ''
    for (const candidate of candidates) {
        const url = normalizeRemoteUrl(candidate)
        if (!url) continue
        if (!isVideoPlayer(url)) return url
        player ||= url
    }
    return player
}

function mediaSource(record: ProtocolRecord): string {
    for (const key of MEDIA_SOURCE_KEYS) {
        const source = normalizeRemoteUrl(record[key])
        if (source) {
            return source
        }
    }
    return ''
}

function isPostImage(source: string): boolean {
    const normalized = source.toLowerCase()
    return !(
        normalized.includes('qlogo') ||
        normalized.includes('/qzone/em/') ||
        normalized.includes('/qz_em/') ||
        normalized.includes('/club/item/parcel/')
    )
}

function extractMarkupImages(markup: string): readonly string[] {
    const result: string[] = []
    for (const match of markup.matchAll(/<img\b[^>]*>/giu)) {
        for (const attribute of [
            'src',
            'data-src',
            'data-original',
            'origin-src',
            'original-src'
        ]) {
            const source = normalizeRemoteUrl(
                extractHtmlAttribute(match[0], attribute)
            )
            if (source) {
                result.push(source)
                break
            }
        }
    }
    return result
}

function belongsTo(record: ProtocolRecord, target: MediaTarget): boolean {
    const postId = extractPostId(record)
    if (postId && target.postId && postId !== target.postId) {
        return false
    }
    const authorId = resolvePostAuthor(record).id
    return !(authorId && target.authorId && authorId !== target.authorId)
}
