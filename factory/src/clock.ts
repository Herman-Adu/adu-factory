// The one clock shape of the runners.

export interface Clock {
  /**
   * The time now. A run waits minutes for an agent or for checks, so each record is stamped with a fresh read,
   * never with the time the run started. Required, so a caller that forgets it does not compile (#144, #156).
   */
  clock: () => Date;
}
