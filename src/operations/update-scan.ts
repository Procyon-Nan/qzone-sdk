import { QzoneParseError } from '../errors.js'
import type { QzoneUpdate } from '../types.js'

interface DatedItem {
    readonly key: string
    readonly createdAt: string | null
}

interface Watermark {
    time: number
    keys: Set<string>
}

interface Scan<T, Cursor> {
    readonly next: Watermark
    readonly items: Map<string, { item: T; time: number }>
    readonly visited: Set<string>
    cursor?: Cursor
}

type ReadPage<T, Cursor> = (cursor?: Cursor) => Promise<{
    readonly items: readonly T[]
    readonly nextCursor: Cursor | null
}>

// 只在完整读到上次水位后提交新水位。单轮读不完时保留续页位置。
const PAGES_PER_CHECK = 6

export class UpdateScan<T extends DatedItem, Cursor> {
    #mark?: Watermark
    #pending?: Scan<T, Cursor>
    #due = 0

    constructor(
        private readonly read: ReadPage<T, Cursor>,
        private readonly resolve: (
            items: T[]
        ) => QzoneUpdate[] | Promise<QzoneUpdate[]>
    ) {}

    get due(): boolean {
        return Date.now() >= this.#due
    }

    async refresh(reconcileMs: number): Promise<QzoneUpdate[]> {
        // 读取列表会清除未读计数。发生错误时，下轮从首页直接重查。
        this.#due = 0
        const mark = this.#mark
        const scan: Scan<T, Cursor> = this.#pending ?? {
            next: { time: mark?.time ?? 0, keys: new Set(mark?.keys) },
            items: new Map(),
            visited: new Set()
        }
        this.#pending = undefined
        for (let page = 0; page < PAGES_PER_CHECK; page++) {
            const { items, nextCursor } = await this.read(scan.cursor)
            let reachedOlder = false
            for (const item of items) {
                if (!item.createdAt) continue
                const time = Date.parse(item.createdAt)
                // 建立基线时也读完最新一秒，避免下一轮把相邻页的旧记录当成新事件。
                reachedOlder = time < (mark?.time ?? scan.next.time)
                if (mark) {
                    if (
                        reachedOlder ||
                        (time === mark.time && mark.keys.has(item.key))
                    )
                        continue
                    scan.items.set(item.key, { item, time })
                }
                if (time > scan.next.time) {
                    scan.next.time = time
                    scan.next.keys.clear()
                }
                if (time === scan.next.time) scan.next.keys.add(item.key)
            }
            if (nextCursor === null || reachedOlder) {
                const fresh = [...scan.items.values()]
                    .sort((a, b) => a.time - b.time)
                    .map(({ item }) => item)
                const updates = await this.resolve(fresh)
                if (!scan.next.time)
                    scan.next.time = Math.floor(Date.now() / 1000) * 1000
                this.#mark = scan.next
                this.#due = Date.now() + reconcileMs
                return updates
            }
            const key = JSON.stringify(nextCursor)
            if (scan.visited.has(key))
                throw new QzoneParseError('空间更新分页游标重复')
            scan.visited.add(key)
            scan.cursor = nextCursor
        }
        this.#pending = scan
        return []
    }
}
