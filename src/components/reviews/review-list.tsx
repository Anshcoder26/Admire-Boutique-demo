"use client";

import { useEffect, useState } from "react";
import { ReviewCard, Stars, type PublicReview } from "@/components/reviews/review-card";

type Summary = { count: number; average: number };

const NO_SUMMARY: Summary = { count: 0, average: 0 };

/**
 * Loads live reviews (optionally for one product) from /api/reviews.
 * `error` is true when they couldn't be loaded, so callers don't mistake a
 * failure for "no reviews yet".
 */
export function useApprovedReviews(productId?: string, limit = 50) {
  const [version, setVersion] = useState(0);
  // Each result remembers which request it answers. Anything else (a new
  // product, a reload) counts as loading, so one product never shows another's
  // reviews while the new ones arrive.
  const requestKey = `${productId ?? ""}|${limit}|${version}`;
  const [result, setResult] = useState<{ key: string; ok: boolean; reviews: PublicReview[]; summary: Summary } | null>(null);

  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ limit: String(limit) });
    if (productId) query.set("productId", productId);
    fetch(`/api/reviews?${query}`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ reviews?: PublicReview[]; summary?: Summary }>;
      })
      .then((data) => {
        if (active) setResult({ key: requestKey, ok: true, reviews: data.reviews ?? [], summary: data.summary ?? NO_SUMMARY });
      })
      .catch(() => {
        if (active) setResult({ key: requestKey, ok: false, reviews: [], summary: NO_SUMMARY });
      });
    return () => {
      active = false;
    };
  }, [productId, limit, requestKey]);

  const current = result?.key === requestKey ? result : null;
  /** Fetch again, e.g. after the customer posts a review or to retry a failure. */
  const reload = () => setVersion((v) => v + 1);
  return {
    loading: !current,
    error: Boolean(current && !current.ok),
    reviews: current?.reviews ?? [],
    summary: current?.summary ?? NO_SUMMARY,
    reload,
  };
}

/** Shown instead of "no reviews" when reviews failed to load. */
export function ReviewsLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-[#b3261e]/25 bg-[#fff5f5] p-5 text-sm text-[var(--ink)]/70">
      <span>Reviews couldn&apos;t be loaded right now.</span>
      <button type="button" onClick={onRetry} className="font-semibold text-[#7D1D1D] underline">
        Try again
      </button>
    </div>
  );
}

export function ReviewSummary({ summary }: { summary: Summary }) {
  if (!summary.count) return null;
  return (
    <p className="flex items-center gap-2 text-sm text-[var(--ink)]/70">
      <Stars rating={Math.round(summary.average)} className="text-base" />
      <span className="font-semibold text-[var(--ink)]">{summary.average.toFixed(1)}</span> out of 5 · {summary.count} review{summary.count === 1 ? "" : "s"}
    </p>
  );
}

export function ReviewList({
  reviews,
  loading,
  error = false,
  onRetry,
  emptyText,
  showProduct = false,
}: {
  reviews: PublicReview[];
  loading: boolean;
  error?: boolean;
  onRetry: () => void;
  emptyText: string;
  showProduct?: boolean;
}) {
  if (loading) return <p className="text-sm text-[var(--ink)]/50">Loading reviews…</p>;
  if (error) return <ReviewsLoadError onRetry={onRetry} />;
  if (reviews.length === 0) {
    return <p className="rounded-lg border border-dashed border-[var(--ink)]/15 p-5 text-sm text-[var(--ink)]/60">{emptyText}</p>;
  }
  return (
    <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
      {reviews.map((review) => (
        <ReviewCard key={review.id} review={review} showProduct={showProduct} />
      ))}
    </div>
  );
}
