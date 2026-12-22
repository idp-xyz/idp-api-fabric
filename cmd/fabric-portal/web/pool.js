// pooled runs work over items, no more than limit at a time, and answers in
// the order of the items.
export async function pooled(items, work, limit = 4) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

// queue answers a function that runs the work given to it, no more than limit
// at a time and in the order given.
export function queue(limit = 4) {
  const waiting = [];
  let running = 0;
  const next = () => {
    while (running < limit && waiting.length) {
      const { work, resolve, reject } = waiting.shift();
      running++;
      Promise.resolve().then(work).then(resolve, reject).finally(() => {
        running--;
        next();
      });
    }
  };
  return work => new Promise((resolve, reject) => {
    waiting.push({ work, resolve, reject });
    next();
  });
}
