import { buildersAccounts } from "./config.mjs";

export const activeBuilders = buildersAccounts.filter(({ enabled }) => enabled !== false);
const activeHandles = new Set(activeBuilders.map(({ handle }) => handle.toLowerCase()));
const exclusionsByHandle = new Map(buildersAccounts.filter(({ excludePatterns }) => excludePatterns?.length)
  .map(({ handle, excludePatterns }) => [
    handle.toLowerCase(), excludePatterns.map((pattern) => new RegExp(pattern, "i")),
  ]));

export function isExcludedBuilderPost(handle, ...content) {
  return exclusionsByHandle.get(handle.toLowerCase())?.some((pattern) =>
    content.some((value) => typeof value === "string" && pattern.test(value))) ?? false;
}

export function isAllowedBuilderPost({ author, content, xPostEvidence }, rawText) {
  return typeof author === "string" && activeHandles.has(author.toLowerCase()) &&
    !isExcludedBuilderPost(author, content, rawText, ...(xPostEvidence?.[0]?.externalLinks ?? []));
}
