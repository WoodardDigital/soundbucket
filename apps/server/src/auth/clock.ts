/** Injectable clock (epoch ms), so expiry logic is testable. */
export type Clock = () => number;
export const systemClock: Clock = () => Date.now();
