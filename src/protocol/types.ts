import { QzoneValidationError } from '../errors.js'
import { asRecord } from './value.js'
import type {
    PostReference,
    QzoneComment,
    QzoneId,
    QzoneMedia,
    QzonePost,
    QzoneShareCard
} from '../types.js'

export interface ProtocolPostAction {
    readonly batchId?: string
    readonly albumComments?: AlbumCommentTarget
    readonly appId: number
    readonly currentLikeKey: string
    readonly unlikeKey: string
    readonly businessParameters: Readonly<Record<string, unknown>>
}

interface AlbumCommentTargetBase {
    readonly albumId: string
    readonly photoId: string
}

export type AlbumCommentTarget =
    | (AlbumCommentTargetBase & {
          readonly kind: 'batch'
          readonly batchId: string
      })
    | (AlbumCommentTargetBase & { readonly kind: 'video' })

export function albumTopic(target: AlbumCommentTarget): string {
    return [
        target.albumId,
        target.photoId,
        target.kind === 'batch' ? target.batchId : 0,
        target.kind === 'batch' ? 4 : 0
    ].join('_')
}

export interface ProtocolPost {
    readonly id: QzoneId
    readonly authorId: QzoneId
    readonly authorNickname: string
    readonly authorAvatarUrl?: string
    readonly content: string
    readonly createdAt: string | null
    readonly likeCount: number
    readonly commentCount: number
    readonly liked: boolean
    readonly media: readonly QzoneMedia[]
    readonly share?: Partial<QzoneShareCard>
    readonly comments: readonly QzoneComment[]
    readonly commentsComplete: boolean
    readonly action: ProtocolPostAction
}

export interface ProtocolFeedPage {
    readonly items: readonly ProtocolPost[]
    readonly cursor: string | null
    readonly hasMore: boolean
}

export function postIdentity(
    post: Pick<ProtocolPost, 'authorId' | 'id'> & {
        action: Pick<ProtocolPostAction, 'appId' | 'batchId' | 'albumComments'>
    }
): string {
    const { appId, albumComments: album } = post.action
    const parts: (number | string)[] = [post.authorId, post.id, appId]
    if (post.action.batchId) parts.push('batch', post.action.batchId)
    else if (album?.kind === 'video')
        parts.push('video', album.albumId, album.photoId)
    return JSON.stringify(parts)
}

export function toPostReference(post: ProtocolPost) {
    const { appId, albumComments, businessParameters } = post.action
    return Object.freeze({
        id: post.id,
        authorId: post.authorId,
        key: postIdentity(post),
        ...(appId !== 311
            ? {
                  locator: JSON.stringify([
                      appId,
                      albumComments ?? post.action.batchId ?? null,
                      businessParameters
                  ])
              }
            : {})
    })
}

function isAlbumTarget(value: unknown): value is AlbumCommentTarget {
    const album = asRecord(value)
    return (
        typeof value === 'object' &&
        album !== null &&
        typeof album.albumId === 'string' &&
        album.albumId.length > 0 &&
        typeof album.photoId === 'string' &&
        album.photoId.length > 0 &&
        (album.kind === 'video' ||
            (album.kind === 'batch' &&
                typeof album.batchId === 'string' &&
                album.batchId.length > 0))
    )
}

export function readLocator(post: PostReference) {
    if (post.locator === undefined) return undefined
    let value: unknown
    try {
        value = JSON.parse(post.locator)
    } catch (cause) {
        throw new QzoneValidationError('动态定位引用无效', { cause })
    }
    if (Array.isArray(value)) {
        const [appId, album, params] = value as unknown[]
        const businessParameters = asRecord(params)
        if (
            appId === 4 &&
            typeof album === 'string' &&
            album &&
            businessParameters
        )
            return { appId, businessParameters, batchId: album }
        if (
            typeof appId === 'number' &&
            Number.isSafeInteger(appId) &&
            businessParameters &&
            (album === null || (appId === 4 && isAlbumTarget(album)))
        ) {
            return {
                appId,
                businessParameters,
                batchId: album?.kind === 'batch' ? album.batchId : undefined,
                albumComments: album ?? undefined
            }
        }
    }
    throw new QzoneValidationError('动态定位引用无效')
}

export function toPublicPost(post: ProtocolPost, videos?: 'cover'): QzonePost {
    const media = post.media.flatMap<QzoneMedia>((item) => {
        if (item.kind !== 'video') return item
        if (videos !== 'cover') return item.url ? item : []
        if (!item.previewUrl) return []
        return Object.freeze({
            kind: 'image',
            url: item.previewUrl,
            videoCover: true
        })
    })
    return Object.freeze({
        ...toPostReference(post),
        author: Object.freeze({
            id: post.authorId,
            nickname: post.authorNickname,
            ...(post.authorAvatarUrl ? { avatarUrl: post.authorAvatarUrl } : {})
        }),
        content: post.content,
        ...(post.share && Object.values(post.share).some(Boolean)
            ? {
                  share: Object.freeze({
                      title: '',
                      summary: '',
                      ...post.share
                  })
              }
            : {}),
        createdAt: post.createdAt,
        likeCount: post.likeCount,
        commentCount: post.commentCount,
        liked: post.liked,
        media: Object.freeze(media),
        comments: post.comments,
        commentsComplete: post.commentsComplete
    })
}
