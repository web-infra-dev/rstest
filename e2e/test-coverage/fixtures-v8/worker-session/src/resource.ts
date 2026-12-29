export function openResource(): string {
  return 'open';
}

export function closeResource(graceful: boolean): string {
  if (graceful) {
    return 'closed';
  }
  return 'forced';
}
