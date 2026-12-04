import { describe, expect, it } from "vitest";
import { applyPatch, PatchError } from "../../../src/live/patch.js";

function frozen<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
        for (const child of Object.values(value)) frozen(child);
        Object.freeze(value);
    }
    return value;
}

describe("applyPatch", () => {
    // RFC 6902, Appendix A.
    it.each([
        [
            "A.1 adds an object member",
            { foo: "bar" },
            [{ op: "add", path: "/baz", value: "qux" }],
            { baz: "qux", foo: "bar" },
        ],
        [
            "A.2 adds an array element",
            { foo: ["bar", "baz"] },
            [{ op: "add", path: "/foo/1", value: "qux" }],
            { foo: ["bar", "qux", "baz"] },
        ],
        ["A.3 removes an object member", { baz: "qux", foo: "bar" }, [{ op: "remove", path: "/baz" }], { foo: "bar" }],
        [
            "A.4 removes an array element",
            { foo: ["bar", "qux", "baz"] },
            [{ op: "remove", path: "/foo/1" }],
            { foo: ["bar", "baz"] },
        ],
        [
            "A.5 replaces a value",
            { baz: "qux", foo: "bar" },
            [{ op: "replace", path: "/baz", value: "boo" }],
            { baz: "boo", foo: "bar" },
        ],
        [
            "A.6 moves a value",
            { foo: { bar: "baz", waldo: "fred" }, qux: { corge: "grault" } },
            [{ op: "move", from: "/foo/waldo", path: "/qux/thud" }],
            { foo: { bar: "baz" }, qux: { corge: "grault", thud: "fred" } },
        ],
        [
            "A.7 moves an array element",
            { foo: ["all", "grass", "cows", "eat"] },
            [{ op: "move", from: "/foo/1", path: "/foo/3" }],
            { foo: ["all", "cows", "eat", "grass"] },
        ],
        [
            "A.8 passes a test",
            { baz: "qux", foo: ["a", 2, "c"] },
            [
                { op: "test", path: "/baz", value: "qux" },
                { op: "test", path: "/foo/1", value: 2 },
            ],
            { baz: "qux", foo: ["a", 2, "c"] },
        ],
        [
            "A.10 adds a nested member object",
            { foo: "bar" },
            [{ op: "add", path: "/child", value: { grandchild: {} } }],
            { foo: "bar", child: { grandchild: {} } },
        ],
        [
            "A.11 ignores unrecognized members of an operation",
            { foo: "bar" },
            [{ op: "add", path: "/baz", value: "qux", xyz: 123 }],
            { foo: "bar", baz: "qux" },
        ],
        [
            "A.14 unescapes ~01 as ~1",
            { "/": 9, "~1": 10 },
            [{ op: "test", path: "/~01", value: 10 }],
            { "/": 9, "~1": 10 },
        ],
        [
            "A.16 appends an array value",
            { foo: ["bar"] },
            [{ op: "add", path: "/foo/-", value: ["abc", "def"] }],
            { foo: ["bar", ["abc", "def"]] },
        ],
        ["moves a value onto itself", { a: 1 }, [{ op: "move", from: "/a", path: "/a" }], { a: 1 }],
    ])("%s", (_name, document, operations, expected) => {
        expect(applyPatch(frozen(document), operations)).toEqual(expected);
    });

    it.each([
        ["A.9 fails a test", { baz: "qux" }, [{ op: "test", path: "/baz", value: "bar" }]],
        ["A.12 adds to a member that does not exist", { foo: "bar" }, [{ op: "add", path: "/baz/bat", value: "qux" }]],
        ["A.15 compares a string with a number", { "/": 9, "~1": 10 }, [{ op: "test", path: "/~01", value: "10" }]],
    ])("%s", (_name, document, operations) => {
        expect(() => applyPatch(frozen(document), operations)).toThrow(PatchError);
    });

    it("copies a value, so changing the copy leaves the original", () => {
        const patched = applyPatch(frozen({ a: { b: [1] } }), [
            { op: "copy", from: "/a", path: "/c" },
            { op: "add", path: "/c/b/-", value: 2 },
        ]);

        expect(patched).toEqual({ a: { b: [1] }, c: { b: [1, 2] } });
    });

    it("replaces and adds at the whole document", () => {
        expect(applyPatch({ a: 1 }, [{ op: "replace", path: "", value: { b: 2 } }])).toEqual({ b: 2 });
        expect(applyPatch({ a: 1 }, [{ op: "add", path: "", value: [1] }])).toEqual([1]);
    });

    it("rolls a window, removing the first point, changing one and appending another, as one patch", () => {
        const points = [1, 2, 3, 4].map((day) => ({ day, value: day * 10 }));
        const document = frozen({ data: { points, total: 100 }, meta: { currency: "usd" } });

        const patched = applyPatch(document, [
            { op: "remove", path: "/data/points/0" },
            { op: "replace", path: "/data/points/2/value", value: 45 },
            { op: "add", path: "/data/points/-", value: { day: 5, value: 50 } },
            { op: "replace", path: "/data/total", value: 145 },
        ]) as typeof document;

        expect(patched.data.points).toEqual([
            { day: 2, value: 20 },
            { day: 3, value: 30 },
            { day: 4, value: 45 },
            { day: 5, value: 50 },
        ]);
        expect(patched.data.total).toBe(145);
        expect(document.data.points).toHaveLength(4);
    });

    it("shares what the patch did not touch and copies only along the paths it changed", () => {
        const document = frozen({ data: { points: [{ value: 1 }, { value: 2 }], untouched: { deep: [1] } }, meta: {} });

        const patched = applyPatch(document, [
            { op: "replace", path: "/data/points/1/value", value: 3 },
            { op: "replace", path: "/data/points/0/value", value: 4 },
        ]) as typeof document;

        expect(patched).not.toBe(document);
        expect(patched.data).not.toBe(document.data);
        expect(patched.data.points).not.toBe(document.data.points);
        expect(patched.data.untouched).toBe(document.data.untouched);
        expect(patched.meta).toBe(document.meta);
        expect(document.data.points).toEqual([{ value: 1 }, { value: 2 }]);
    });

    it("leaves the document as it was when an operation fails partway", () => {
        const document = frozen({ a: [1, 2] });

        expect(() =>
            applyPatch(document, [
                { op: "add", path: "/a/-", value: 3 },
                { op: "remove", path: "/missing" },
            ]),
        ).toThrow(/Operation 1/);
        expect(document).toEqual({ a: [1, 2] });
    });

    it("names the value that is not a container when a path goes through one", () => {
        expect(() => applyPatch({ a: { b: 1 } }, [{ op: "add", path: "/a/b/c", value: 2 }])).toThrow(
            "Operation 0: /a/b is not an object or an array",
        );
        expect(() => applyPatch(1, [{ op: "add", path: "/a", value: 2 }])).toThrow(
            'Operation 0: "" is not an object or an array',
        );
    });

    it("keeps __proto__ an ordinary member", () => {
        const patched = applyPatch({}, [{ op: "add", path: "/__proto__", value: { polluted: true } }]) as Record<
            string,
            unknown
        >;

        expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
        expect(Object.keys(patched)).toEqual(["__proto__"]);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it.each([
        ["a patch that is not an array", { op: "add", path: "/a", value: 1 }],
        ["an operation that is not an object", ["add"]],
        ["an unknown operation", [{ op: "merge", path: "/a", value: 1 }]],
        ["an add without a value", [{ op: "add", path: "/a" }]],
        ["a path that is not a JSON Pointer", [{ op: "add", path: "a", value: 1 }]],
        ["an index with a leading zero", [{ op: "replace", path: "/list/01", value: 1 }]],
        ["an index past the end", [{ op: "add", path: "/list/3", value: 1 }]],
        ["a replace of a member that does not exist", [{ op: "replace", path: "/missing", value: 1 }]],
        ["removing the whole document", [{ op: "remove", path: "" }]],
        ["moving a value into its own child", [{ op: "move", from: "/list", path: "/list/0" }]],
        ["moving a missing value onto itself", [{ op: "move", from: "/missing", path: "/missing" }]],
        ["moving a missing element onto itself", [{ op: "move", from: "/list/2", path: "/list/2" }]],
        ["a bad escape", [{ op: "add", path: "/a~2", value: 1 }]],
    ])("refuses %s", (_name, operations) => {
        expect(() => applyPatch(frozen({ list: [1, 2] }), operations)).toThrow(PatchError);
    });
});
