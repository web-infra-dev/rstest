declare module '*.txt' {
  const assetPath: string;

  export default assetPath;
}

declare module '*?url' {
  const assetUrl: string;

  export default assetUrl;
}
