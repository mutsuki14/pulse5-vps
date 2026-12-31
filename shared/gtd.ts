// Leave time for an authenticated post-cancel read before the next slot.
export const gtdReviewEnd = 275;
export const gtdGrantThrough = gtdReviewEnd + 10;

export type GtdCheck = {
  orderId: string;
  conditionId: string;
  assetId: string;
  t: number;
  claimed: number;
  side: 1 | -1;
  price: number;
  shares: number;
  preOpen?: true;
};

export type GtdReport = {
  state: "live" | "closed" | "pending" | "review" | "unavailable";
  filled: number;
  paid: number;
};

export type Resting = Pick<GtdCheck, "t" | "price" | "shares"> & {
  until: number;
  filled: number;
  paid: number;
  state: "sending" | "live" | "pending" | "canceling" | "review" | "closed";
};
