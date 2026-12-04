export function slidingWindow<T>(messages: readonly T[], size: number): T[] {
  if (size <= 0) return [];
  return messages.slice(-size);
}
