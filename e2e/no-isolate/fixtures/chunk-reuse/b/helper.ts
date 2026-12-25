/** Emitted as its own chunk, which only the setup file next to it loads. */
export const requireByName = (name: string): unknown => require(name);
