import { useEffect, useState } from "react";
import { toast } from "sonner";
import { market } from "./market";
import {
  autoReviewKey,
  reserveAutoReview,
  reviewCandidate,
} from "./autoReview";
import type { LiveProps } from "../Forecast";

function readAutoReview() {
  try {
    return localStorage.getItem(autoReviewKey) === "true";
  } catch {
    return false;
  }
}

export function useReview(forecast: LiveProps, monitoring: boolean) {
  const [auto, setAuto] = useState(readAutoReview);
  const [active, setActive] = useState(
    () => document.visibilityState === "visible" && navigator.onLine,
  );
  useEffect(() => {
    const sync = () => setAuto(readAutoReview());
    const storage = (event: StorageEvent) => {
      if (event.key === null || event.key === autoReviewKey) sync();
    };
    const visibility = () => {
      sync();
      setActive(document.visibilityState === "visible" && navigator.onLine);
    };
    window.addEventListener("storage", storage);
    window.addEventListener("online", visibility);
    window.addEventListener("offline", visibility);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("storage", storage);
      window.removeEventListener("online", visibility);
      window.removeEventListener("offline", visibility);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  function toggle() {
    const next = !auto;
    try {
      if (next) localStorage.setItem(autoReviewKey, "true");
      else localStorage.removeItem(autoReviewKey);
      setAuto(next);
    } catch {
      setAuto(false);
      toast.error("浏览器无法保存设置，自动复核已暂停。");
    }
  }

  const utils = market.useUtils();
  const call = market.reviewAI.useMutation({
    retry: false,
    networkMode: "always",
    onSettled: () => {
      void utils.reference.invalidate();
      void utils.board.invalidate();
      void utils.history.invalidate();
      void utils.stats.invalidate();
    },
  });
  const candidate = reviewCandidate(forecast);
  const t = candidate?.t,
    venue = candidate?.venue,
    mode = forecast.mode;
  const { mutate, isPending, variables } = call;
  const attempted = variables?.t;
  useEffect(() => {
    if (
      !auto ||
      !active ||
      !monitoring ||
      isPending ||
      !t ||
      !venue ||
      t === attempted ||
      document.visibilityState !== "visible" ||
      !navigator.onLine
    )
      return;
    try {
      if (!reserveAutoReview(localStorage, t)) return;
    } catch {
      return;
    }
    mutate(
      { t, mode, venue },
      {
        onError: () => toast.error("本场自动复核未完成，不会自动重试。"),
      },
    );
  }, [auto, active, monitoring, isPending, t, mode, venue, attempted, mutate]);

  return { auto, toggle, call, candidate };
}
