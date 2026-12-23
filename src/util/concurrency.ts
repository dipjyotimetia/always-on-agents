/** Do `work` for every item, at most `limit` at a time. The results keep the order of the items. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const queue = items.entries();
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (const [index, item] of queue) {
      results[index] = await work(item, index);
    }
  });
  await Promise.all(runners);
  return results;
}
