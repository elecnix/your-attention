/** A width and a height, in pixels. */
export interface Size { width: number; height: number }
/** The width and height of a mermaid SVG, from its viewBox, or null when it has none to read. */
export function naturalSize(svg: string): Size | null;
/** The size a diagram of `natural` size opens at on a `screen`: as large as the screen fits, never below its own size. */
export function zoomSize(natural: Size, screen: Size): Size;
/** The SVG with its id, and every reference to it, renamed for the full-screen copy. */
export function zoomedSvg(svg: string): string;
/** The size a picture of `natural` size opens at on a `screen`: shrunk to fit, never grown past its own size. Null until it loads. */
export function imageSize(natural: { width: number; height: number }, screen: { width: number; height: number }): { width: number; height: number } | null;
