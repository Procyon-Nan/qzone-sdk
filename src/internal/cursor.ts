import { QzoneValidationError } from '../errors.js'

const MAX_CURSOR_ENTRIES = 256

export class CursorStore<T> {
    readonly #entries = new Map<string, { context: string; value: T }>()

    create(context: string, value: T): string {
        const cursor = crypto.randomUUID()
        this.#entries.set(cursor, { context, value })
        if (this.#entries.size > MAX_CURSOR_ENTRIES) {
            this.#entries.delete(this.#entries.keys().next().value!)
        }
        return cursor
    }

    read(cursor: string, context: string): T {
        const entry = this.#entries.get(cursor)
        if (entry?.context !== context) {
            throw new QzoneValidationError('动态分页游标无效或不属于当前请求')
        }
        return entry.value
    }

    clear(): void {
        this.#entries.clear()
    }
}
