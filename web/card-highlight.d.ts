/** Mark every match of `terms` in the text under `root`, in document order, and answer the ranges it registered. */
export function highlightCard(root: Node | null, terms: string[]): Range[];
/** Take every mark off the page. */
export function clearCardHighlight(): void;
