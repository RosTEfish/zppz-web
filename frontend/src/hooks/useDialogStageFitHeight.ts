import { useCallback, useLayoutEffect, useState } from "react";

/** Measure the visible dialog content box so a square preview stage can fit without scrolling. */
export function useDialogStageFitHeight(enabled = true) {
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const [fitHeight, setFitHeight] = useState<number | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => {
    setContentNode(node);
  }, []);

  useLayoutEffect(() => {
    if (!enabled || !contentNode) {
      setFitHeight(null);
      return;
    }

    const update = () => {
      const style = window.getComputedStyle(contentNode);
      const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
      const next = Math.floor(contentNode.clientHeight - padding);
      setFitHeight(next > 0 ? next : null);
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(contentNode);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [contentNode, enabled]);

  return { contentRef, fitHeight };
}
