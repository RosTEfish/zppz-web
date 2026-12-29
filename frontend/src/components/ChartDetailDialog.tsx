import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Box, Dialog, DialogContent, Stack, useMediaQuery, useTheme, type SxProps, type Theme } from "@mui/material";
import { ChartDetailHeading } from "./ChartCard";
import { ChartPreviewStage, type PreviewSource } from "./ChartPreviewDialog";
import { useDialogStageFitHeight } from "../hooks/useDialogStageFitHeight";

/** Shared chart detail dialog shell: title, preview stage and right-hand details column. */
export function ChartDetailDialog({
  overline,
  title,
  coverUrl,
  previewSource,
  sourceId,
  levelLabel,
  canPreview,
  onDownload,
  onClose,
  side,
  below,
  sideWidth = 320,
  sideSpacing = 2,
  sideSx,
}: {
  overline: string;
  title: string;
  coverUrl?: string;
  previewSource: PreviewSource;
  sourceId: number;
  levelLabel: string;
  canPreview: boolean;
  onDownload: () => Promise<void>;
  onClose: () => void;
  side: ReactNode | ((controls: { previewActive: boolean; setPreviewActive: Dispatch<SetStateAction<boolean>> }) => ReactNode);
  below?: ReactNode;
  sideWidth?: number;
  sideSpacing?: number;
  sideSx?: SxProps<Theme>;
}) {
  const theme = useTheme();
  const mobile = useMediaQuery(theme.breakpoints.down("sm"));
  const [previewActive, setPreviewActive] = useState(false);
  const { contentRef, fitHeight } = useDialogStageFitHeight(true);
  const close = () => {
    setPreviewActive(false);
    onClose();
  };
  return (
    <Dialog
      open
      onClose={close}
      fullWidth
      maxWidth="lg"
      fullScreen={mobile}
      slotProps={{ paper: { sx: { overflow: "hidden", maxHeight: { sm: "calc(100dvh - 32px)" } } } }}
    >
      <ChartDetailHeading overline={overline} title={title} onClose={close} />
      <DialogContent ref={contentRef} sx={{ p: { xs: 0, sm: 3 }, bgcolor: "background.default" }}>
        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "minmax(0, 1fr)", md: `minmax(0, 1fr) ${sideWidth}px` },
            gap: { xs: 0, sm: 3 },
            alignItems: "start",
          }}
        >
          <ChartPreviewStage
            active={previewActive}
            source={previewSource}
            sourceId={sourceId}
            title={title}
            coverUrl={coverUrl}
            levelLabel={levelLabel}
            canPreview={canPreview}
            fitHeight={previewActive ? null : fitHeight}
            onActivate={() => setPreviewActive(true)}
            onDownload={onDownload}
          />
          <Stack spacing={sideSpacing} sx={sideSx}>
            {typeof side === "function" ? side({ previewActive, setPreviewActive }) : side}
          </Stack>
        </Box>
        {below}
      </DialogContent>
    </Dialog>
  );
}
