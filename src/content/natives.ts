// Built-ins for the replacements in spoof-main.ts, taken before the page's first script.
// A page can put its own in their place, and then whatever is looked up later runs its code:
// it gets the real function as `this` of fn.call(), or answers Number.isNaN() as it likes.
//
// So what runs after the script has loaded uses only these and syntax that looks nothing up:
// literals, own indexes, rest parameters, object spread, templates of primitives. Not
// [...list], for…of, `const [a] = list`, list.push() or fn.call(). What the engine is to read
// has to be bare(), or it also reads Object.prototype. tests/spoof-hardening.test.ts checks it.
export const { apply, construct } = Reflect;
export const { create, freeze } = Object;
export const { abs, max, min, round, trunc } = Math;
export const { isFinite } = Number;
export const toObject = Object;
export const RealProxy = Proxy;

const { defineProperty } = Object;
const { getOwnPropertyDescriptor } = Object;

/** The same object without a prototype, so that a missing property is just missing. */
export const bare = <T extends object>(o: T): T => ({ __proto__: null, ...o });

export function descriptorOf(o: object, key: string): PropertyDescriptor | undefined {
  const d = getOwnPropertyDescriptor(o, key);
  return d && bare(d);
}

export function define(o: object, key: PropertyKey, descriptor: PropertyDescriptor): void {
  defineProperty(o, key, bare(descriptor));
}

/** A method as a function of its object, instead of fn.call(). */
export const uncurry = <A extends unknown[], R>(fn: (...args: A) => R) =>
  (self: unknown, ...args: A): R => apply(fn, self, args) as R;

export const isObject = (v: unknown): v is object => (typeof v === 'object' && v !== null) || typeof v === 'function';

const { toPrimitive: TO_PRIMITIVE } = Symbol;

/** What the engine turns an object into when it wants a number or a text, whichever it prefers. */
export function toPrimitive(o: object): unknown {
  const v = o as Record<PropertyKey, unknown>;
  const own = v[TO_PRIMITIVE];
  if (own !== undefined && own !== null) {
    const result: unknown = apply(own as () => unknown, o, ['default']);
    if (!isObject(result)) return result;
  } else {
    for (let i = 0; i < 2; i++) {
      const method = i ? v.toString : v.valueOf;
      if (typeof method !== 'function') continue;
      const result: unknown = apply(method, o, []);
      if (!isObject(result)) return result;
    }
  }
  throw new TypeError('Cannot convert object to primitive value');
}
