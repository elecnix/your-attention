/** One line of a remark's words, relative to the card. */
export interface MarkRect { left: number; top: number; right: number; bottom: number }
/** Where a remark's words are drawn: each line's box, and the last one, under which its popover opens. */
export interface MarkPlace { rects: MarkRect[]; last: MarkRect }
/** The index of the smallest remark under a point of the card, or -1. */
export function markAt(marks: (MarkPlace | null | undefined)[], x: number, y: number): number;
/** For each mark, whether its words sit inside the words of a larger remark. */
export function nestedMarks(marks: (MarkPlace | null | undefined)[]): boolean[];
