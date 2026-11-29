export default {
  // TypeScript 文件 → oxlint + oxfmt
  '*.{ts,tsx,mjs}': ['oxlint --fix', 'oxfmt --write --no-error-on-unmatched-pattern'],
  // JSON / Markdown / YAML → oxfmt
  '*.{json,md,yaml,yml}': ['oxfmt --write --no-error-on-unmatched-pattern'],
};
