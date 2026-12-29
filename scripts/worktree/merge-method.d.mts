// The type the factory (factory/src, TypeScript) uses of merge-method.mjs; not the whole module.
/** What a repo's `mergeMethodCommand` may answer. */
export type MergeAnswer = "merge" | "squash";
export function isMergeAnswer(text: string): text is MergeAnswer;
