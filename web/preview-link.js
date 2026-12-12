// Which addresses have a link preview: a GitHub pull request or issue, or a Linear ticket. src/core/previews.ts reads
// the same addresses on the inbox's side, and a unit test holds the two together.
const PREVIEWABLE = /^https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+|linear\.app\/[\w-]+\/issue\/[A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#]\S*)?$/;

export const previewLinkOf = (href) => PREVIEWABLE.test(href);
