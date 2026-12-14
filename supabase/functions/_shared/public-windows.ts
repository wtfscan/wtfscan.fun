export const publicWindows = ['5M', '15M', '1H', '4H', '24H'] as const;
export type PublicWindow = typeof publicWindows[number];
