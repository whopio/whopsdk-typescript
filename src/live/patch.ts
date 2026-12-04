/**
 * JSON Patch (RFC 6902) for live reads: a `stream.patch` event's operations applied to the answer the
 * stream holds. Every operation is supported: add, remove, replace, move, copy and test.
 *
 * The answer is never changed in place. The patched answer is a new value that shares every object and
 * array the patch did not touch with the answer it came from, so a consumer comparing references (React)
 * sees new ones only along the paths that changed. Each object or array on a changed path is copied once
 * per patch however many operations touch it.
 *
 * A patch that cannot be applied (a path that does not exist, a failed `test`, an operation that is not
 * one of the six) throws a `PatchError` and leaves the answer as it was.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Container = Json[] | { [key: string]: Json };

/** Why a patch could not be applied. */
export class PatchError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PatchError";
    }
}

/** `document` with `operations` applied in order, as a new value; see the module's documentation. */
export function applyPatch(document: unknown, operations: unknown): unknown {
    if (!Array.isArray(operations)) throw new PatchError("A patch is an array of operations");
    const draft = new Draft(document as Json);
    operations.forEach((operation, index) => {
        try {
            draft.apply(operation);
        } catch (error) {
            if (error instanceof PatchError) throw new PatchError(`Operation ${index}: ${error.message}`);
            throw error;
        }
    });
    return draft.root;
}

class Draft {
    root: Json;
    // The objects and arrays this patch copied, which later operations may change in place.
    readonly #owned = new Set<Container>();

    constructor(root: Json) {
        this.root = root;
    }

    apply(operation: unknown): void {
        if (typeof operation !== "object" || operation === null || Array.isArray(operation)) {
            throw new PatchError("An operation is an object");
        }
        const { op, path, value, from } = operation as Record<string, unknown>;
        const target = pointer(path, "path");
        switch (op) {
            case "add":
                this.add(target, required(operation, value));
                return;
            case "remove":
                this.remove(target);
                return;
            case "replace":
                this.replace(target, required(operation, value));
                return;
            case "move": {
                const source = pointer(from, "from");
                if (isPrefix(source, target) && source.length !== target.length) {
                    throw new PatchError("A value cannot move into one of its own children");
                }
                if (source.length === target.length && isPrefix(source, target)) this.get(source);
                else this.add(target, this.remove(source));
                return;
            }
            case "copy":
                this.add(target, JSON.parse(JSON.stringify(this.get(pointer(from, "from")))) as Json);
                return;
            case "test":
                if (!equal(this.get(target), required(operation, value))) {
                    throw new PatchError(`The value at ${String(path)} is not the one the test expects`);
                }
                return;
            default:
                throw new PatchError(`"${String(op)}" is not an operation`);
        }
    }

    get(tokens: string[]): Json {
        let node = this.root;
        for (const token of tokens) {
            if (Array.isArray(node)) node = node[existingIndex(node, token)] as Json;
            else if (isObject(node) && hasOwn(node, token)) node = node[token] as Json;
            else throw new PatchError(`${format(tokens)} does not exist`);
        }
        return node;
    }

    add(tokens: string[], value: Json): void {
        if (tokens.length === 0) {
            this.root = value;
            return;
        }
        const parent = this.parentOf(tokens);
        const key = tokens[tokens.length - 1] as string;
        if (Array.isArray(parent)) parent.splice(insertionIndex(parent, key), 0, value);
        else setMember(parent, key, value);
    }

    remove(tokens: string[]): Json {
        if (tokens.length === 0) throw new PatchError("The whole document cannot be removed");
        const parent = this.parentOf(tokens);
        const key = tokens[tokens.length - 1] as string;
        if (Array.isArray(parent)) return parent.splice(existingIndex(parent, key), 1)[0] as Json;
        if (!hasOwn(parent, key)) throw new PatchError(`${format(tokens)} does not exist`);
        const removed = parent[key] as Json;
        delete parent[key];
        return removed;
    }

    replace(tokens: string[], value: Json): void {
        if (tokens.length === 0) {
            this.root = value;
            return;
        }
        const parent = this.parentOf(tokens);
        const key = tokens[tokens.length - 1] as string;
        if (Array.isArray(parent)) parent[existingIndex(parent, key)] = value;
        else if (hasOwn(parent, key)) setMember(parent, key, value);
        else throw new PatchError(`${format(tokens)} does not exist`);
    }

    // The container that holds `tokens`' last token, copied along the way so it may change in place.
    parentOf(tokens: string[]): Container {
        this.root = this.own(this.root, []);
        let node = this.root as Container;
        for (let depth = 0; depth < tokens.length - 1; depth++) {
            const token = tokens[depth] as string;
            const at = Array.isArray(node) ? existingIndex(node, token) : token;
            const child = Array.isArray(node) ? node[at as number] : hasOwn(node, token) ? node[token] : undefined;
            if (child === undefined) throw new PatchError(`${format(tokens.slice(0, depth + 1))} does not exist`);
            const owned = this.own(child, tokens.slice(0, depth + 1));
            if (Array.isArray(node)) node[at as number] = owned;
            else setMember(node, token, owned);
            node = owned as Container;
        }
        return node;
    }

    // `node` as a container this patch may change: itself once copied, otherwise a copy.
    own(node: Json, tokens: string[]): Json {
        if (Array.isArray(node)) {
            if (this.#owned.has(node)) return node;
            const copy = [...node];
            this.#owned.add(copy);
            return copy;
        }
        if (isObject(node)) {
            if (this.#owned.has(node)) return node;
            const copy = { ...node };
            this.#owned.add(copy);
            return copy;
        }
        throw new PatchError(`${format(tokens)} is not an object or an array`);
    }
}

// An own member even for a key such as `__proto__`, which plain assignment would treat as the prototype.
function setMember(object: { [key: string]: Json }, key: string, value: Json): void {
    Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}

function required(operation: object, value: unknown): Json {
    if (!hasOwn(operation, "value")) throw new PatchError("The operation has no value");
    return value as Json;
}

// A JSON Pointer (RFC 6901) as its reference tokens: "" is the whole document.
function pointer(value: unknown, member: string): string[] {
    if (typeof value !== "string") throw new PatchError(`The operation's ${member} is not a JSON Pointer`);
    if (value === "") return [];
    if (!value.startsWith("/")) throw new PatchError(`${value} is not a JSON Pointer`);
    return value
        .slice(1)
        .split("/")
        .map((token) => {
            if (/~(?![01])/.test(token)) throw new PatchError(`${value} has an escape that is neither ~0 nor ~1`);
            return token.replace(/~1/g, "/").replace(/~0/g, "~");
        });
}

function isPrefix(prefix: string[], tokens: string[]): boolean {
    return prefix.length <= tokens.length && prefix.every((token, index) => token === tokens[index]);
}

function format(tokens: string[]): string {
    return tokens.map((token) => `/${token.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("") || '""';
}

const INDEX = /^(0|[1-9][0-9]*)$/;

function existingIndex(array: Json[], token: string): number {
    if (!INDEX.test(token)) throw new PatchError(`"${token}" is not an array index`);
    const index = Number(token);
    if (index >= array.length) throw new PatchError(`Index ${index} is past the array's end`);
    return index;
}

function insertionIndex(array: Json[], token: string): number {
    if (token === "-") return array.length;
    if (!INDEX.test(token)) throw new PatchError(`"${token}" is not an array index`);
    const index = Number(token);
    if (index > array.length) throw new PatchError(`Index ${index} is past the array's end`);
    return index;
}

function hasOwn(object: object, key: string): boolean {
    return Object.getOwnPropertyDescriptor(object, key) !== undefined;
}

function isObject(value: Json): value is { [key: string]: Json } {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function equal(left: Json, right: Json): boolean {
    if (left === right) return true;
    if (Array.isArray(left)) {
        return (
            Array.isArray(right) &&
            left.length === right.length &&
            left.every((item, index) => equal(item, right[index] as Json))
        );
    }
    if (isObject(left) && isObject(right)) {
        const keys = Object.keys(left);
        return (
            keys.length === Object.keys(right).length &&
            keys.every((key) => hasOwn(right, key) && equal(left[key] as Json, right[key] as Json))
        );
    }
    return false;
}
