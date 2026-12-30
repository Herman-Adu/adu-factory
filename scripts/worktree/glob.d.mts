// The types glob.mjs has for the factory (factory/src, TypeScript).
/** `dir/**` matches anything under dir; `*` stays within one path segment. */
export function globToRegExp(glob: string): RegExp;
