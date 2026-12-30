import type { ReactNode } from "react";
import { Box, Card, CardActionArea, CardContent, Checkbox, DialogTitle, IconButton, Stack, Typography } from "@mui/material";
import { X } from "lucide-react";
import { ChartCardCover } from "./ChartCardCover";
import { chartLevelAccent } from "./chartLevelStyle";
import { useEventTheme } from "../contexts/EventThemeProvider";

export function ChartDetailHeading({
  overline,
  title,
  onClose,
}: {
  overline: string;
  title: string;
  onClose: () => void;
}) {
  return (
    <DialogTitle sx={{ px: { xs: 2, sm: 3 }, py: 1.75, borderBottom: 1, borderColor: "divider" }}>
      <Stack direction="row" spacing={2} sx={{ justifyContent: "space-between", alignItems: "center" }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="overline" color="primary.main" sx={{ fontWeight: 800, letterSpacing: ".12em" }}>{overline}</Typography>
          <Typography variant="h2" noWrap title={title}>{title}</Typography>
        </Box>
        <IconButton aria-label="关闭谱面详情" onClick={onClose}><X size={20} /></IconButton>
      </Stack>
    </DialogTitle>
  );
}

export function ChartCardShell({
  title,
  coverUrl,
  selected,
  selecting,
  selectionDisabled = false,
  selectable = true,
  dimWhenUnselectable = false,
  containIntrinsicSize,
  dataLane,
  levelSlot,
  footer,
  children,
  onOpen,
  onToggleSelection,
}: {
  title: string;
  coverUrl?: string;
  selected: boolean;
  selecting: boolean;
  selectionDisabled?: boolean;
  selectable?: boolean;
  dimWhenUnselectable?: boolean;
  containIntrinsicSize: string;
  dataLane?: string;
  levelSlot?: string;
  footer?: ReactNode;
  children: ReactNode;
  onOpen: () => void;
  onToggleSelection: () => void;
}) {
  const { palette } = useEventTheme();
  const isJ = dataLane === "j";
  const levelAccent = chartLevelAccent(levelSlot ?? "", palette);
  return (
    <Card
      variant="outlined"
      data-lane={dataLane}
      data-level-slot={levelSlot ? `lv_${levelSlot}` : undefined}
      sx={{
        position: "relative",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        borderWidth: isJ ? 2 : 1,
        borderColor: selected ? "primary.main" : isJ ? "secondary.main" : "divider",
        outline: selected ? "2px solid" : "none",
        outlineColor: "primary.main",
        contentVisibility: "auto",
        containIntrinsicSize,
        opacity: dimWhenUnselectable && selecting && !selectable ? 0.55 : 1,
      }}
    >
      <CardActionArea
        onClick={onOpen}
        disabled={selecting && (!selectable || selectionDisabled)}
        sx={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "stretch" }}
      >
        <ChartCardCover src={coverUrl} fallbackTint={palette.tint} fallbackWash={palette.wash} />
        <CardContent
          sx={{
            width: "100%",
            flex: 1,
            display: "flex",
            flexDirection: "column",
            bgcolor: "background.paper",
            borderTop: levelAccent ? "3px solid" : undefined,
            borderColor: levelAccent,
          }}
        >
          <Typography variant="h3" noWrap title={title}>{title}</Typography>
          {children}
        </CardContent>
      </CardActionArea>
      {footer}
      {selecting ? (
        <Checkbox
          checked={selected}
          disabled={selectionDisabled || !selectable}
          slotProps={{ input: { "aria-label": `选择 ${title}` } }}
          sx={{ position: "absolute", top: 6, right: 6, zIndex: 1, bgcolor: "rgba(255,255,255,.9)", "&:hover": { bgcolor: "white" } }}
          onClick={(event) => event.stopPropagation()}
          onChange={onToggleSelection}
        />
      ) : null}
    </Card>
  );
}
