import { Box } from "@mui/material";
import { Music2 } from "lucide-react";
import type { ReactNode } from "react";

/** Landscape card header that still shows a square jacket in full. */
export const CHART_CARD_COVER_ASPECT = "3 / 2";

export function ChartCardCover({
  src,
  fallbackTint,
  fallbackWash,
  fallback,
}: {
  src?: string | null;
  fallbackTint: string;
  fallbackWash: string;
  fallback?: ReactNode;
}) {
  if (!src) {
    return (
      <Box
        sx={{
          aspectRatio: CHART_CARD_COVER_ASPECT,
          width: "100%",
          flexShrink: 0,
          display: "grid",
          placeItems: "center",
          backgroundImage: `linear-gradient(135deg, ${fallbackTint}, ${fallbackWash})`,
          color: "primary.dark",
        }}
      >
        {fallback ?? <Music2 size={38} strokeWidth={1.5} />}
      </Box>
    );
  }

  return (
    <Box
      sx={{
        position: "relative",
        aspectRatio: CHART_CARD_COVER_ASPECT,
        width: "100%",
        flexShrink: 0,
        overflow: "hidden",
        bgcolor: "primary.light",
      }}
    >
      <Box
        component="img"
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
        decoding="async"
        sx={{
          position: "absolute",
          inset: "-18%",
          width: "136%",
          height: "136%",
          objectFit: "cover",
          filter: "blur(22px) saturate(1.15)",
          transform: "scale(1.06)",
          pointerEvents: "none",
        }}
      />
      <Box
        component="img"
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        sx={{
          position: "relative",
          zIndex: 1,
          display: "block",
          width: "100%",
          height: "100%",
          objectFit: "contain",
        }}
      />
    </Box>
  );
}
