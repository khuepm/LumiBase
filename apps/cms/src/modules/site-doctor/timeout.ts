/** `work`, or what `late` returns (or throws) after `limitMs`. `work` is not stopped, only no longer waited for. */
export async function withTimeout<T, L>(work: Promise<T>, limitMs: number, late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The loser of the race may still reject; nobody is waiting for it.
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      new Promise<L>((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            resolve(late());
          } catch (err) {
            reject(err as Error);
          }
        }, limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
